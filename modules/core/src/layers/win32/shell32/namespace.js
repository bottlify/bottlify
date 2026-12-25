/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The shell namespace: the desktop, the computer under it, the drives under
 * that and the directories of the volume under those, walked through
 * IShellFolder and IEnumIDList the way a folder browser a program builds for
 * itself walks the real one.
 *
 * An item id list is the currency here, and its encoding is the whole design:
 * every item carries the full text of what it names -- `C:\Program Files` for
 * a directory, `::{clsid}` for the computer -- so a list turns back into a
 * path without a table, and a list the program has combined from a parent and
 * a child by its own ILCombine (which walks `cb` fields and copies bytes) still
 * ends in an item that says where it is. A program only ever compares, copies
 * and hands these back, which is what lets the content be ours to choose.
 */

import { IUNKNOWN_METHODS } from '../ole32/objects.js';
import { createAdapter } from '../oleaut32/objects.js';
import { STRRET, STRRET_CAPACITY, STRRET_CSTR } from '../common/strret.js';
import { encodeAnsi } from '../kernel32/locale.js';
import { utf16z } from '../common/utf16.js';
import { wholeAddress } from '../common/pointers.js';

export const IID_ISHELLFOLDER = '{000214E6-0000-0000-C000-000000000046}';
export const IID_IENUMIDLIST = '{000214F2-0000-0000-C000-000000000046}';
const IID_IUNKNOWN = '{00000000-0000-0000-C000-000000000046}';

/**
 * The computer, as the shell names it for parsing: a program that sees the
 * `::` prefix knows the item is no path and asks for the display name instead.
 */
export const MY_COMPUTER = '::{20D04FE0-3AEA-1069-A2D8-08002B30309D}';
const MY_COMPUTER_NAME = 'My Computer';

/**
 * The Control Panel, a folder of the desktop's with nothing of the volume
 * in it: its applets are no files here, so it lists none.
 */
export const CONTROL_PANEL = '::{21EC2020-3AEA-1069-A2DD-08002B30309D}';
const CONTROL_PANEL_NAME = 'Control Panel';
const SFGAO_CANLINK = 0x4;

const S_OK = 0;
const S_FALSE = 1;
const E_NOINTERFACE = 0x80004002 | 0;
const E_NOTIMPL = 0x80004001 | 0;
const E_INVALIDARG = 0x80070057 | 0;
const E_OUTOFMEMORY = 0x8007000e | 0;

export const SHCONTF_FOLDERS = 0x20;
export const SHCONTF_NONFOLDERS = 0x40;

const SFGAO_FILESYSANCESTOR = 0x10000000;
export const SFGAO_FOLDER = 0x20000000;
const SFGAO_FILESYSTEM = 0x40000000;
const SFGAO_HASSUBFOLDER = 0x80000000;

const SHGDN_FORPARSING = 0x8000;
const SHGDN_FORADDRESSBAR = 0x4000;

const MAX_PATH = 260;

/**
 * Text in the ANSI page, with its terminator: how a STRRET_CSTR hands it back.
 *
 * @param {string} text @returns {Uint8Array}
 */
const sz = text=>encodeAnsi(`${text}\0`);

/**
 * The bytes of a list of one item whose data is the text in UTF-16, which a path of any letters
 * comes back whole from, then the empty item that ends every list: `cb` is a WORD counting itself.
 *
 * @param {string} text
 * @returns {Uint8Array}
 */
export function listBytes(text){
    const data = utf16z(text);
    const item = 2 + data.length;
    const bytes = new Uint8Array(item + 2);
    bytes[0] = item & 0xff;
    bytes[1] = item >>> 8;
    bytes.set(data, 2);
    return bytes;
}

/** @typedef {import('../common/guest.js').Guest} NamespaceMemory */

/**
 * The texts of a list's items, first to last: a list the program combined
 * from several of ours reads as the texts of each.
 *
 * @param {NamespaceMemory} guest
 * @param {number} list
 * @returns {string[]}
 */
export function itemsOf(guest, list){
    const texts = [];
    let at = wholeAddress(list);
    // A list is short, but a pointer to something else is not, and walking it
    // by its own `cb` fields would run until a zero word turned up.
    for (let n = 0; at !== 0 && n < 64; n++)
    {
        const item = guest.u16(at);
        if (item < 3)
        {
            break;
        }
        texts.push(guest.W.read(at + 2, (item - 2) >> 1));
        at += item;
    }
    return texts;
}

/**
 * The path a list names, or null for one that names no place on a volume:
 * the computer itself, or a list this build did not make.
 *
 * @param {NamespaceMemory} guest
 * @param {number} list
 * @returns {string | null}
 */
export function pathOfList(guest, list){
    const last = itemsOf(guest, list).at(-1) ?? null;
    return last === null || last.startsWith('::') ? null : last;
}

/**
 * Where a list's last item starts, which is the list itself when it is
 * empty: what SHBindToParent hands back as the child, a pointer into the
 * caller's own list rather than a copy.
 *
 * @param {NamespaceMemory} guest
 * @param {number} list
 * @returns {number}
 */
function lastItemOf(guest, list){
    let last = wholeAddress(list);
    let at = wholeAddress(list);
    for (let n = 0; at !== 0 && n < 64; n++)
    {
        const item = guest.u16(at);
        if (item < 3)
        {
            break;
        }
        last = at;
        at += item;
    }
    return last;
}

/**
 * The folder an item is in: the desktop for the computer, the computer for
 * a drive's root, and the directory above for a path; undefined for text
 * that names no place this namespace has.
 *
 * @param {string} text
 * @returns {string | null | undefined}  null is the desktop
 */
export function parentOf(text){
    if (text === MY_COMPUTER || text === CONTROL_PANEL)
    {
        return null;
    }
    if (/^[A-Za-z]:\\$/.test(text))
    {
        return MY_COMPUTER;
    }
    const cut = text.replace(/\\+$/, '').lastIndexOf('\\');
    if (cut < 0)
    {
        return undefined;
    }
    const parent = text.slice(0, cut);
    return /^[A-Za-z]:$/.test(parent) ? `${parent}\\` : parent;
}

/**
 * @typedef {Object} NamespaceVolume
 * @property {() => string[]} drives
 * @property {(path: string) => { isDirectory: boolean } | null} stat
 * @property {(path: string) => { name: string, isDirectory: boolean }[]} list
 */

/**
 * A method of a namespace object, as the bridge publishes it: `invoke` sees
 * the object and the arguments with `this` removed.
 *
 * @template S
 * @typedef {Object} NamespaceMethod
 * @property {string} name
 * @property {number} [argBytes]
 * @property {string} [sig]
 * @property {'queryInterface' | 'addRef' | 'release'} [builtin]
 * @property {(object: { state: S }, args: number[]) => number} [invoke]
 */

/**
 * @typedef {Object} NamespaceDeps
 * @property {(object: import('../oleaut32/objects.js').ComAdapter, interfaceId: string) => number} publish
 *           Puts an interface into guest memory and answers with its pointer.
 * @property {(bytes: number) => number} allocate
 *           The task allocator's heap: a list handed out is freed with IMalloc.
 * @property {NamespaceMemory} guest
 * @property {NamespaceVolume} volume
 * @property {() => string | null} [documents]
 *           Where the user's documents are on the volume: the folder the
 *           desktop's "My Documents" item is.
 */

/** The desktop's "My Documents" item, as a parsing name names it. */
const MY_DOCUMENTS = '::{450D8FBA-AD25-11D0-98A8-0800361B1103}';

/**
 * @typedef {Object} NamespaceItem
 * @property {string} text   What its item id carries.
 * @property {string} name   What a browser shows for it.
 * @property {number} attributes
 */

/**
 * What is where in the namespace, by the text an item carries.
 *
 * @param {NamespaceVolume} volume @param {() => string | null} [documents]  `NamespaceDeps`'.
 */
export function createNamespaceItems(volume, documents){
    /** @param {string} path @param {string} name */
    const join = (path, name)=>(path.endsWith('\\') ? path + name : `${path}\\${name}`);

    /** @param {string} path */
    const hasSubfolder = path=>volume.list(path).some(entry=>entry.isDirectory);

    /** @param {string} path */
    const directoryItem = path=>({
        text: path,
        name: /^[A-Za-z]:\\$/.test(path) ? `Local Disk (${path.slice(0, 2)})` : path.split('\\').pop() ?? path,
        attributes: (SFGAO_FOLDER | SFGAO_FILESYSTEM | SFGAO_FILESYSANCESTOR
            | (hasSubfolder(path) ? SFGAO_HASSUBFOLDER : 0)) >>> 0,
    });

    /** The one item the desktop has. */
    const computerItem = {
        text: MY_COMPUTER, name: MY_COMPUTER_NAME,
        attributes: (SFGAO_FOLDER | SFGAO_FILESYSANCESTOR | SFGAO_HASSUBFOLDER) >>> 0,
    };

    /** The Control Panel, which Windows reaches by its parsing name. */
    const controlPanelItem = {
        text: CONTROL_PANEL, name: CONTROL_PANEL_NAME,
        attributes: (SFGAO_CANLINK | SFGAO_FOLDER | SFGAO_HASSUBFOLDER) >>> 0,
    };

    /**
     * What a list's last item names, wherever it is in the namespace: a
     * program hands back the lists it was given, and what they carry is
     * enough to know them again.
     *
     * @param {string} text
     * @returns {NamespaceItem | null}
     */
    const itemFor = text=>{
        if (text === MY_COMPUTER)
        {
            return computerItem;
        }
        if (text === CONTROL_PANEL)
        {
            return controlPanelItem;
        }
        const entry = volume.stat(text);
        if (!entry)
        {
            return null;
        }
        return entry.isDirectory
            ? directoryItem(text)
            : { text, name: text.split('\\').pop() ?? text, attributes: SFGAO_FILESYSTEM };
    };

    /**
     * What a parsing name stands for: a path, or one of the desktop's own
     * items by its CLSID, which the shell takes in any case -- "My
     * Documents" the folder on the volume it is, "My Computer" itself.
     *
     * @param {string} text
     */
    const parsingName = text=>{
        const upper = text.toUpperCase();
        if (upper === MY_COMPUTER || upper === CONTROL_PANEL)
        {
            return upper;
        }
        // The Control Panel is in the computer, and is named through it too.
        if (upper === `${MY_COMPUTER}\\${CONTROL_PANEL}`)
        {
            return CONTROL_PANEL;
        }
        if (upper === MY_DOCUMENTS)
        {
            return documents?.() ?? text;
        }
        return text;
    };

    /**
     * The children of a folder, folders first as the shell lists them.
     *
     * @param {string | null} folder  Null is the desktop.
     * @param {number} flags
     * @returns {NamespaceItem[]}
     */
    const childrenOf = (folder, flags)=>{
        if (folder === null)
        {
            return (flags & SHCONTF_FOLDERS) !== 0 ? [computerItem] : [];
        }
        if (folder === CONTROL_PANEL)
        {
            return [];
        }
        if (folder === MY_COMPUTER)
        {
            return (flags & SHCONTF_FOLDERS) === 0
                ? [] : volume.drives().map(letter=>directoryItem(`${letter[0].toUpperCase()}:\\`));
        }
        const listed = volume.list(folder);
        const folders = (flags & SHCONTF_FOLDERS) === 0
            ? [] : listed.filter(entry=>entry.isDirectory)
                .map(entry=>directoryItem(join(folder, entry.name)));
        const files = (flags & SHCONTF_NONFOLDERS) === 0
            ? [] : listed.filter(entry=>!entry.isDirectory).map(entry=>({
                text: join(folder, entry.name), name: entry.name, attributes: SFGAO_FILESYSTEM,
            }));
        return [...folders, ...files];
    };

    return { itemFor, parsingName, childrenOf, join };
}

/**
 * @param {NamespaceDeps} deps
 */
export function createShellNamespace({ publish, allocate, guest, volume, documents }){
    const { itemFor, parsingName, childrenOf } = createNamespaceItems(volume, documents);

    /** @param {string} text @returns {number} where the list was put, or zero */
    const listFor = text=>{
        const bytes = listBytes(text);
        const at = allocate(bytes.length);
        if (at !== 0)
        {
            guest.setBytes(at, bytes);
        }
        return at;
    };

    /**
     * Puts an object's interface into guest memory and writes the pointer
     * where the caller asked; the creation reference is the one it holds.
     *
     * @param {import('../oleaut32/objects.js').ComAdapter} object
     * @param {string} iid @param {number} out
     */
    const handOut = (object, iid, out)=>{
        const pointer = publish(object, iid);
        guest.setPtr(out, pointer);
        if (pointer !== 0 && iid === IID_ISHELLFOLDER)
        {
            folders.set(pointer, object);
        }
        return pointer === 0 ? E_OUTOFMEMORY : S_OK;
    };
    /**
     * The folders handed out, by the pointer the program holds: a program
     * hands one back to say where an item is (SHCreateShellItem).
     *
     * @type {Map<number, import('../oleaut32/objects.js').ComAdapter>}
     */
    const folders = new Map();

    /**
     * @typedef {Object} FolderState
     * @property {string | null} folder  Null is the desktop.
     */
    /**
     * @typedef {Object} EnumeratorState
     * @property {NamespaceItem[]} items
     * @property {number} at
     */

    // One method table per interface, built once: the bridge shares a vtable
    // among every object published with the same table, and a table made per
    // object would be a vtable per object.
    /** @type {Readonly<Record<string, readonly NamespaceMethod<FolderState>[]>>} */
    let folderInterfaces = {};
    /** @type {Readonly<Record<string, readonly NamespaceMethod<EnumeratorState>[]>>} */
    let enumeratorInterfaces = {};

    /** @param {string | null} folder */
    const folderObject = folder=>createAdapter(
        /** @type {FolderState} */ ({ folder }), folderInterfaces);
    /** @param {NamespaceItem[]} items @param {number} at */
    const enumeratorObject = (items, at)=>createAdapter(
        /** @type {EnumeratorState} */ ({ items, at }), enumeratorInterfaces);


    /** @type {readonly NamespaceMethod<FolderState>[]} */
    const folderMethods = Object.freeze([
        ...IUNKNOWN_METHODS,
        /*
                 * HRESULT ParseDisplayName(HWND, LPBC, LPOLESTR name, ULONG *eaten,
                 *   LPITEMIDLIST *ppidl, ULONG *attributes)
                 *
                 * A path the volume has becomes its item; the whole of it is
                 * eaten. Attributes go back through the same mask as
                 * GetAttributesOf.
                 */
        { sig: 'HRESULT ParseDisplayName(HWND hwnd, IBindCtx *pbc, LPWSTR pszDisplayName, ULONG '
                + '*pchEaten, PIDLIST_RELATIVE *ppidl, ULONG *pdwAttributes)',
        name: 'ParseDisplayName',
        invoke: (object, [, , name, eaten, out, attributes])=>{
            // No name, or nowhere to put the item, is refused before
            // either is touched.
            if (name === 0 || out === 0)
            {
                if (out !== 0)
                {
                    guest.setPtr(out, 0);
                }
                return E_INVALIDARG;
            }
            const text = guest.wstr(name, MAX_PATH * 2);
            guest.setPtr(out, 0);
            // A path in the `\\?\` form is no display name.
            const item = text.startsWith('\\\\?\\') ? null : itemFor(parsingName(text));
            if (!item)
            {
                return E_INVALIDARG;
            }
            const list = listFor(item.text);
            guest.setPtr(out, list);
            // Windows leaves the count it was given as it was
            // (Wine's shfldr_special, against Windows).
            void eaten;
            if (attributes !== 0)
            {
                const mask = guest.u32(attributes);
                guest.set32(attributes, (item.attributes & mask) >>> 0);
            }
            return list === 0 ? E_OUTOFMEMORY : S_OK;
        } },
        /* HRESULT EnumObjects(HWND, SHCONTF flags, IEnumIDList **ppenum) */
        { sig: 'HRESULT EnumObjects(HWND hwnd, SHCONTF grfFlags, IEnumIDList **ppenumIDList)',
            name: 'EnumObjects',
            invoke: (object, [, flags, out])=>handOut(
                enumeratorObject(childrenOf(object.state.folder, flags >>> 0), 0),
                IID_IENUMIDLIST, out) },
        /*
                 * HRESULT BindToObject(PCUIDLIST_RELATIVE pidl, LPBC, REFIID, void **ppv)
                 *
                 * The folder a child is: only a folder binds, and only as
                 * IShellFolder.
                 */
        { sig: 'HRESULT BindToObject(PCUIDLIST_RELATIVE pidl, IBindCtx *pbc, REFIID riid, void '
                + '**ppv)',
        name: 'BindToObject',
        invoke: (object, [pidl, , riid, out])=>{
            const iid = guest.guid(riid);
            const item = itemFor(itemsOf(guest, pidl).at(-1) ?? '');
            if (!item || (item.attributes & SFGAO_FOLDER) === 0)
            {
                guest.setPtr(out, 0);
                return E_INVALIDARG;
            }
            if (iid !== IID_ISHELLFOLDER && iid !== IID_IUNKNOWN)
            {
                guest.setPtr(out, 0);
                return E_NOINTERFACE;
            }
            return handOut(folderObject(item.text), IID_ISHELLFOLDER, out);
        } },
        { sig: 'HRESULT BindToStorage(PCUIDLIST_RELATIVE pidl, IBindCtx *pbc, REFIID riid, void '
                + '**ppv)',
        name: 'BindToStorage', invoke: ()=>E_NOTIMPL },
        /*
                 * HRESULT CompareIDs(LPARAM, PCUIDLIST_RELATIVE, PCUIDLIST_RELATIVE)
                 *
                 * The order of a folder listing, as a signed short in the
                 * code of a successful HRESULT: the computer before any path,
                 * then by name without regard to case.
                 */
        { sig: 'HRESULT CompareIDs(LPARAM lParam, PCUIDLIST_RELATIVE pidl1, PCUIDLIST_RELATIVE '
                + 'pidl2)',
        name: 'CompareIDs',
        invoke: (object, [, first, second])=>{
            const a = itemsOf(guest, first).at(-1) ?? '';
            const b = itemsOf(guest, second).at(-1) ?? '';
            const rank = (/** @type {string} */ text)=>
                (text.startsWith('::') ? '\0' : '') + text.toLowerCase();
            const order = rank(a) < rank(b) ? -1 : rank(a) > rank(b) ? 1 : 0;
            return order & 0xffff;
        } },
        { sig: 'HRESULT CreateViewObject(HWND hwndOwner, REFIID riid, void **ppv)',
            name: 'CreateViewObject', invoke: ()=>E_NOTIMPL },
        /*
                 * HRESULT GetAttributesOf(UINT cidl, PCUITEMID_CHILD_ARRAY apidl,
                 *   SFGAOF *rgfInOut)
                 *
                 * The attributes every named item has, within the mask the
                 * caller passed in.
                 */
        { sig: 'HRESULT GetAttributesOf(UINT cidl, PCUITEMID_CHILD_ARRAY apidl, SFGAOF '
                + '*rgfInOut)',
        name: 'GetAttributesOf',
        invoke: (object, [count, lists, inOut])=>{
            let mask = guest.u32(inOut);
            let shared = 0xffffffff;
            for (let n = 0; n < (count >>> 0); n++)
            {
                const list = guest.ptr(lists + n * guest.pointerSize);
                const item = itemFor(itemsOf(guest, list).at(-1) ?? '');
                if (!item)
                {
                    guest.set32(inOut, 0);
                    return E_INVALIDARG;
                }
                shared = (shared & item.attributes) >>> 0;
            }
            mask = (mask & shared) >>> 0;
            guest.set32(inOut, mask);
            return S_OK;
        } },
        { sig: 'HRESULT GetUIObjectOf(HWND hwndOwner, UINT cidl, PCUITEMID_CHILD_ARRAY apidl, '
                + 'REFIID riid, UINT *rgfReserved, void **ppv)',
        name: 'GetUIObjectOf', invoke: ()=>E_NOTIMPL },
        /*
                 * HRESULT GetDisplayNameOf(PCUITEMID_CHILD pidl, SHGDNF flags,
                 *   STRRET *name)
                 *
                 * For parsing, what the item carries; otherwise what a browser
                 * shows. Answered in place as STRRET_CSTR, which needs no
                 * allocation and no freeing.
                 */
        { sig: 'HRESULT GetDisplayNameOf(PCUITEMID_CHILD pidl, SHGDNF uFlags, STRRET *pName)',
            name: 'GetDisplayNameOf',
            invoke: (object, [pidl, flags, out])=>{
                const item = itemFor(itemsOf(guest, pidl).at(-1) ?? '');
                if (!item)
                {
                    return E_INVALIDARG;
                }
                // For the address bar a virtual item is named as it is shown.
                const parsing = ((flags >>> 0) & SHGDN_FORPARSING) !== 0
                    && !(((flags >>> 0) & SHGDN_FORADDRESSBAR) !== 0 && item.text.startsWith('::'));
                const text = parsing ? item.text : item.name;
                guest.set32(out, STRRET_CSTR);
                guest.setBytes(out + STRRET.at(guest.pointerSize).cStr,
                    sz(text.slice(0, STRRET_CAPACITY - 1)));
                return S_OK;
            } },
        { sig: 'HRESULT SetNameOf(HWND hwnd, PCUITEMID_CHILD pidl, LPCWSTR pszName, SHGDNF '
                + 'uFlags, PITEMID_CHILD *ppidlOut)',
        name: 'SetNameOf', invoke: ()=>E_NOTIMPL },
    ]);
    folderInterfaces = Object.freeze({ [IID_ISHELLFOLDER]: folderMethods });

    /** @type {readonly NamespaceMethod<EnumeratorState>[]} */
    const enumeratorMethods = Object.freeze([
        ...IUNKNOWN_METHODS,
        /*
                     * HRESULT Next(ULONG celt, LPITEMIDLIST *rgelt, ULONG *fetched)
                     *
                     * S_FALSE once fewer than asked remain, which is what ends a
                     * caller's loop; each list is the caller's to free.
                     */
        { sig: 'HRESULT Next(ULONG celt, PITEMID_CHILD *rgelt, ULONG *pceltFetched)',
            name: 'Next',
            invoke: (object, [count, out, fetched])=>{
                let n = 0;
                while (n < (count >>> 0) && object.state.at < object.state.items.length)
                {
                    const list = listFor(object.state.items[object.state.at].text);
                    if (list === 0)
                    {
                        return E_OUTOFMEMORY;
                    }
                    guest.setPtr(out + n * guest.pointerSize, list);
                    object.state.at++;
                    n++;
                }
                if (fetched !== 0)
                {
                    guest.set32(fetched, n);
                }
                return n === (count >>> 0) ? S_OK : S_FALSE;
            } },
        { sig: 'HRESULT Skip(ULONG celt)',
            name: 'Skip',
            invoke: (object, [count])=>{
                object.state.at = Math.min(object.state.items.length,
                    object.state.at + (count >>> 0));
                return object.state.at < object.state.items.length ? S_OK : S_FALSE;
            } },
        { sig: 'HRESULT Reset(void)',
            name: 'Reset',
            invoke: object=>{
                object.state.at = 0;
                return S_OK;
            } },
        { sig: 'HRESULT Clone(IEnumIDList **ppenum)',
            name: 'Clone',
            invoke: (object, [out])=>handOut(
                enumeratorObject(object.state.items, object.state.at),
                IID_IENUMIDLIST, out) },
    ]);
    enumeratorInterfaces = Object.freeze({ [IID_IENUMIDLIST]: enumeratorMethods });

    return {
        /**
         * The desktop folder, into guest memory: what SHGetDesktopFolder
         * answers with, a fresh object carrying one reference each time.
         *
         * @param {number} out
         */
        desktop: out=>handOut(folderObject(null), IID_ISHELLFOLDER, out),
        /**
         * The desktop folder as a COM class's object, what
         * CoCreateInstance(CLSID_ShellDesktop) makes: the same folder
         * SHGetDesktopFolder answers.
         *
         * @returns {import('../ole32/objects.js').ComClassDefinition}
         */
        desktopClass: ()=>({
            state: /** @type {FolderState} */ ({ folder: null }),
            interfaces: [{ id: IID_ISHELLFOLDER, methods: /** @type {any[]} */ (
                folderMethods.slice(IUNKNOWN_METHODS.length)) }],
        }),
        /**
         * The folder a list's last item is in, into guest guest, and where
         * that item starts: SHBindToParent. An empty list is the desktop,
         * bound to itself.
         *
         * @param {number} list @param {number} riid @param {number} out
         * @returns {{ hr: number, last: number }}
         */
        parent: (list, riid, out)=>{
            const last = lastItemOf(guest, list);
            const text = itemsOf(guest, list).at(-1);
            const folder = text === undefined ? null : parentOf(text);
            const iid = guest.guid(riid);
            if (folder === undefined || (iid !== IID_ISHELLFOLDER && iid !== IID_IUNKNOWN))
            {
                guest.setPtr(out, 0);
                return { hr: folder === undefined ? E_INVALIDARG : E_NOINTERFACE, last };
            }
            return { hr: handOut(folderObject(folder), IID_ISHELLFOLDER, out), last };
        },
        /**
         * What the desktop's ParseDisplayName finds for a name: the item's
         * text and attributes, or null for a name this namespace has not.
         *
         * @param {string} name
         */
        parse: name=>{
            try
            {
                const item = itemFor(parsingName(name));
                return item ? { text: item.text, attributes: item.attributes } : null;
            }
            catch (e){
                // A name the volume refuses outright -- a wildcard, a tab -- names nothing.
                if (e && typeof e === 'object' && 'code' in e)
                {
                    return null;
                }
                throw e;
            }
        },
        /**
         * The folder a list names, into guest memory: the desktop's
         * BindToObject, and the desktop itself for an empty list.
         *
         * @param {number} list @param {number} riid @param {number} out
         */
        bind: (list, riid, out)=>{
            const iid = guest.guid(riid);
            const text = itemsOf(guest, list).at(-1);
            const item = text === undefined ? null : itemFor(text);
            if (text !== undefined && (!item || (item.attributes & SFGAO_FOLDER) === 0))
            {
                guest.setPtr(out, 0);
                return E_INVALIDARG;
            }
            if (iid !== IID_ISHELLFOLDER && iid !== IID_IUNKNOWN)
            {
                guest.setPtr(out, 0);
                return E_NOINTERFACE;
            }
            return handOut(folderObject(item ? item.text : null), IID_ISHELLFOLDER, out);
        },
        /** @param {string} text @returns {number} */
        listFor,
        /**
         * What an item's text names -- its parsing name, display name and
         * attributes -- or null for one no longer there.
         *
         * @param {string} text
         * @returns {NamespaceItem | null}
         */
        describe: text=>{
            try
            {
                return itemFor(text);
            }
            catch (e){
                if (e && typeof e === 'object' && 'code' in e)
                {
                    return null;
                }
                throw e;
            }
        },
        /**
         * The folder an IShellFolder pointer this namespace handed out is --
         * its text, null for the desktop -- or undefined for any other
         * pointer, and for one whose object is gone.
         *
         * @param {number} pointer
         * @returns {string | null | undefined}
         */
        folderAt: pointer=>{
            const object = folders.get(wholeAddress(pointer));
            return object && !object.destroyed
                ? /** @type {FolderState} */ (object.state).folder : undefined;
        },
        /** @param {number} list */
        pathOf: list=>pathOfList(guest, list),
    };
}
