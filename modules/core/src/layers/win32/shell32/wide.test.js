/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The shell's objects - the namespace, links, items, image lists - and the calls that answer a
 * pointer, with every address past 4 GiB.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { processAt, wrongAddresses } from '../../graphics/seam/wide.fixture.js';
import { guestOf, madeBy, methodsOf, oleEnv, slotOf } from '../ole32/wide-ole.fixture.js';
import { argBytesOf } from '../../../system/signature.js';
import { createShellFunctions } from './functions.js';
import { CLSID_INTERNET_SHORTCUT, registerInternetShortcutClass } from './internet-shortcut.js';
import { CLSID_SHELL_LINK, registerShellLinkClasses } from './shelllink.js';

/** @typedef {import('../../graphics/seam/wide.fixture.js').WideProcess} WideProcess */
/** @typedef {(word: number) => number} Part  an argument's memory */

const PAST_4_GIB = 2 ** 32 + 0x20000000;
const ABOVE_2_GIB = 0x90000000;
const IID = {
    SHELL_FOLDER: '{000214E6-0000-0000-C000-000000000046}',
    SHELL_LINK_A: '{000214EE-0000-0000-C000-000000000046}',
    SHELL_LINK_W: '{000214F9-0000-0000-C000-000000000046}',
    PERSIST_FILE: '{0000010B-0000-0000-C000-000000000046}',
    LINK_DATA_LIST: '{45E2B4AE-B1C3-11D0-B92F-00A0C90312E1}',
    URL_A: '{FBF23B80-E3F0-101B-8488-00AA003E56F8}',
    URL_W: '{CABB0DA0-DA57-11CF-9974-0020AFD79762}',
    IMAGE_LIST: '{46EB5926-582E-4017-9FDF-E8998DAA0950}',
    PROPERTY_STORE: '{886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99}',
    SHELL_ITEM: '{43826D1E-E718-42EE-BC55-A1E261C37BFE}',
    PERSIST_ID_LIST: '{1079ACFC-29BD-11D3-8E0D-00C04F6837D5}',
    IMAGE_FACTORY: '{BCC18B79-BA16-442F-80C4-8A59C30C463B}',
};
const VT_UI4 = 19;
const FOLDER = 'C:\\Games';
/** Everything is on the volume, and is a folder. */
const volume = { drives: ()=>['C'], stat: ()=>({ isDirectory: true }),
    list: ()=>[{ name: 'Saved', isDirectory: true }] };

/** @type {WeakMap<WideProcess, any>} */
const made = new WeakMap();
/** shell32 in `process`. @param {WideProcess} process */
const shell32 = process=>{
    const known = made.get(process);
    if (known)
    {
        return known;
    }
    const { ole } = oleEnv(process);
    const table = createShellFunctions(/** @type {any} */ ({ guest: guestOf(process),
        allocate: ole.heap.allocate, free: ole.heap.free, publish: ole.vtables.publish, volume,
        folders: { Desktop: FOLDER, Personal: FOLDER, AppData: FOLDER, 'Local AppData': FOLDER },
        library: (/** @type {string} */ name)=>(name === 'ole32.dll' ? { CoTaskMemAlloc: {
            handler: (/** @type {number[]} */ [bytes])=>ole.heap.allocate(bytes) } } : {}) }));
    made.set(process, table);
    return table;
};
/** @param {WideProcess} process @param {string} text */
const guid = (process, text)=>{
    const at = process.allocateFar(16);
    guestOf(process).setGuid(at, text);
    return at;
};
/** @param {WideProcess} process @param {string} text */
const wide = (process, text)=>{
    const at = process.allocateFar(text.length * 2 + 2);
    guestOf(process).writeWide(at, text);
    return at;
};
const desktop = (/** @type {WideProcess} */ process)=>
    madeBy(process, shell32(process).SHGetDesktopFolder);
const enumerator = async(/** @type {WideProcess} */ process)=>{
    const folder = await desktop(process);
    const out = process.allocateFar(8);
    const SHCONTF_FOLDERS = 0x20;
    assert.equal(await process.call(folder, slotOf(process, folder, 'EnumObjects'),
        [0, SHCONTF_FOLDERS, out]), 0);
    return guestOf(process).ptr(out);
};
/** A list of the folder, by `use`: into an argument's memory, or as an address. */
const listAt = (/** @type {WideProcess} */ process)=>
    shell32(process).ILCreateFromPathW.handler([wide(process, FOLDER)]);
/**
 * Lists in the memory of the arguments given.
 *
 * @param {number[]} words
 * @returns {(process: WideProcess, pointer: number, part: Part) => Promise<void>}
 */
const lists = (...words)=>async(process, _, part)=>{
    const list = await listAt(process);
    words.forEach(word=>guestOf(process).copy(part(word), list, 64));
};
const item = (/** @type {string} */ iid)=>(/** @type {WideProcess} */ process)=>
    madeBy(process, shell32(process).SHCreateItemFromParsingName, wide(process, FOLDER), 0,
        guid(process, iid));
/**
 * A class's object, by one of its interfaces.
 *
 * @param {(registry: any, host: any) => void} register @param {string} clsid @param {string} iid
 */
const created = (register, clsid, iid)=>(/** @type {WideProcess} */ process)=>{
    const { ole } = oleEnv(process);
    if (!ole.registry.isRegistered(clsid))
    {
        register(ole.registry, { guest: guestOf(process), allocate: ole.heap.allocate,
            free: ole.heap.free });
    }
    return ole.publish(ole.registry.create(clsid), iid);
};
const link = (/** @type {string} */ iid)=>created(registerShellLinkClasses, CLSID_SHELL_LINK, iid);
const shortcut = (/** @type {string} */ iid)=>
    created(registerInternetShortcutClass, CLSID_INTERNET_SHORTCUT, iid);

const interfaceOf = (/** @type {string} */ called, /** @type {(process: any) => any} */ make,
    /** @type {import('../ole32/wide-ole.fixture.js').Calls} */ more = {})=>
    methodsOf(processAt(8, PAST_4_GIB), called, make, more);

const INTERFACES = [
    interfaceOf('IShellFolder', desktop, { before: {
        ParseDisplayName: (process, _, part)=>guestOf(process).writeWide(part(2), FOLDER),
        BindToObject: lists(0), CompareIDs: lists(1, 2), GetDisplayNameOf: lists(0),
    } }),
    interfaceOf('IEnumIDList', enumerator),
    interfaceOf('IShellLinkA', link(IID.SHELL_LINK_A)),
    interfaceOf('IShellLinkW', link(IID.SHELL_LINK_W)),
    interfaceOf('IPersistFile of a link', link(IID.PERSIST_FILE)),
    interfaceOf('IShellLinkDataList', link(IID.LINK_DATA_LIST)),
    interfaceOf('IUniformResourceLocatorA', shortcut(IID.URL_A)),
    interfaceOf('IUniformResourceLocatorW', shortcut(IID.URL_W)),
    interfaceOf('IPersistFile of a shortcut', shortcut(IID.PERSIST_FILE)),
    interfaceOf('IImageList', process=>madeBy(process, shell32(process).SHGetImageList, 0,
        guid(process, IID.IMAGE_LIST)), { only: ['GetIconSize'] }),
    interfaceOf('IPropertyStore', process=>madeBy(process,
        shell32(process).SHGetPropertyStoreForWindow, 0x10010,
        guid(process, IID.PROPERTY_STORE)), { before: {
        // A value to list, under a key of zeros.
        GetAt: async(process, store)=>{
            const [key, value] = [process.allocateFar(24), process.allocateFar(24)];
            guestOf(process).set16(value, VT_UI4);
            assert.equal(await process.call(store, slotOf(process, store, 'SetValue'),
                [key, value]), 0);
        },
    } }),
    interfaceOf('IShellItem', item(IID.SHELL_ITEM)),
    interfaceOf('IPersistIDList', item(IID.PERSIST_ID_LIST)),
    interfaceOf('IShellItemImageFactory', item(IID.IMAGE_FACTORY)),
];
const of = (/** @type {string} */ one, /** @type {string[]} */ ...names)=>
    names.map(argument=>`${one}.${argument}`);
/** Arguments no method reads, and why. @type {Record<string, string>} */
const UNREAD = Object.fromEntries(/** @type {[string, string[]][]} */ ([
    ['answered E_NOTIMPL: a folder here has no storage, view or menu, and is not renamed',
        of('IShellFolder', 'BindToStorage pidl', 'BindToStorage pbc', 'BindToStorage riid',
            'BindToStorage ppv', 'CreateViewObject riid', 'CreateViewObject ppv',
            'GetUIObjectOf apidl', 'GetUIObjectOf riid', 'GetUIObjectOf rgfReserved',
            'GetUIObjectOf ppv', 'SetNameOf pidl', 'SetNameOf pszName', 'SetNameOf ppidlOut')],
    ['no option of a bind context changes the answer', [...of('IShellFolder',
        'BindToObject pbc', 'ParseDisplayName pbc'), 'IShellItem.BindToHandler pbc']],
    ['Windows leaves the count as it was', ['IShellFolder.ParseDisplayName pchEaten']],
    ['read for a handler there is, which zeros name none of', ['IShellItem.BindToHandler riid']],
    ['read of an item made here, as in the test of two', of('IShellItem', 'Compare psi',
        'Compare piOrder')],
    ['no browser opens it, which is said', ['IUniformResourceLocatorA.InvokeCommand purlici',
        'IUniformResourceLocatorW.InvokeCommand purlici']],
]).flatMap(([why, which])=>which.map(argument=>[argument, why])));

test('no shell method cuts an address past 4 GiB, or takes one for null', async()=>{
    assert.deepEqual((await wrongAddresses(await Promise.all(INTERFACES), UNREAD, 8,
        PAST_4_GIB)).wrong, []);
});

test('a 32-bit program\'s shell pointers above 2 GiB are its own', async()=>{
    assert.deepEqual((await wrongAddresses(await Promise.all(INTERFACES), UNREAD, 4,
        ABOVE_2_GIB)).wrong, []);
});

for (const [width, base] of /** @type {[4 | 8, number][]} */ ([[4, ABOVE_2_GIB],
    [8, PAST_4_GIB]]))
{
    const bits = `${width * 8}-bit`;
    /** An out pointer the program has not cleared. @param {WideProcess} process */
    const dirty = process=>{
        const out = process.allocateFar(8);
        guestOf(process).fill(out, 0xee, 8);
        return out;
    };

    test(`a call that answers a pointer writes all of it, ${bits}`, async()=>{
        const LOCAL_APP_DATA = '{F1B32785-6FBA-4FCF-9D55-7B8E7F157091}';
        /** @type {[string, (process: WideProcess, out: number) => number[]][]} */
        const calls = [
            ['SHGetKnownFolderPath', (process, out)=>[guid(process, LOCAL_APP_DATA), 0, 0, out]],
            ['SHParseDisplayName', (process, out)=>[wide(process, FOLDER), 0, out, 0, 0]],
            ['SHILCreateFromPath', (process, out)=>[wide(process, FOLDER), out, 0]],
            ['SHGetImageList', (process, out)=>[0, guid(process, IID.IMAGE_LIST), out]],
            ['SHCreateItemFromParsingName', (process, out)=>
                [wide(process, FOLDER), 0, guid(process, IID.SHELL_ITEM), out]],
        ];
        for (const [name, args] of calls)
        {
            const process = processAt(width, base);
            const out = dirty(process);
            assert.equal(await shell32(process)[name].handler(args(process, out)) | 0, 0, name);
            const pointer = guestOf(process).ptr(out);
            assert.ok(pointer >= base && pointer < base + process.far.length, name);
            process.end();
        }
    });

    test(`an item compared with another tells the order in the program's memory, ${bits}`,
        async()=>{
            const process = processAt(width, base);
            const [one, two] = [await item(IID.SHELL_ITEM)(process), await madeBy(process,
                shell32(process).SHCreateItemFromParsingName, wide(process, 'C:\\Music'), 0,
                guid(process, IID.SHELL_ITEM))];
            const order = dirty(process);
            const S_FALSE = 1;
            assert.equal(await process.call(one, slotOf(process, one, 'Compare'),
                [two, 0, order]), S_FALSE);
            assert.equal(guestOf(process).i32(order), -1);
            process.end();
        });
}

test('each of an image list\'s methods takes the arguments its header gives it', async()=>{
    const process = processAt(4, ABOVE_2_GIB);
    const list = await madeBy(process, shell32(process).SHGetImageList, 0,
        guid(process, IID.IMAGE_LIST));
    const { methods } = process.vtables.objectAt(list).interfaceFor(IID.IMAGE_LIST);
    // commoncontrols.h, in the 32-bit bytes each pops: with four for all, a call left its own.
    assert.deepEqual(methods.slice(3).map((/** @type {any} */ method)=>
        argBytesOf(method, { method: true })),
    [16, 16, 12, 16, 16, 8, 8, 16, 12, 20, 32, 12, 12, 12, 12, 8, 8, 12, 8, 16, 4, 16, 8, 12, 20,
        8, 20, 12, 12]);
    process.end();
});
