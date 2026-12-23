/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * OLE's interfaces called with every pointer past 4 GiB, at 2^33 and, in a 32-bit process,
 * above 2 GiB: each argument read, written or called through whole.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { processAt, wrongAddresses } from '../../graphics/seam/wide.fixture.js';
import { guestOf, madeBy, methodsOf, oleEnv, slotOf } from './wide-ole.fixture.js';
import { createAdviseFunctions } from './advise.js';
import { createTaskAllocator } from './allocator.js';
import { createClipboardFunctions } from './clipboard.js';
import { registerComponentCategories } from './comcat.js';
import { createDataCaches } from './datacache.js';
import { createDefaultHandlers } from './defhandler.js';
import { createMonikerFunctions } from './monikers.js';
import { createOle2Functions } from './ole2.js';
import { FORMATETC, STGMEDIUM, createOleUtil } from './oleutil.js';
import { createPropertySetFunctions } from './propset.js';
import { STGM } from './storage.js';

/** @typedef {import('../../graphics/seam/wide.fixture.js').WideProcess} WideProcess */
/** @typedef {(word: number) => number} Part  an argument's memory */

const P = null;
const PAST_4_GIB = 2 ** 32 + 0x20000000;
const interfaceOf = (/** @type {string} */ called, /** @type {(process: any) => any} */ make,
    /** @type {import('./wide-ole.fixture.js').Calls} */ more = {})=>
    methodsOf(processAt(8, PAST_4_GIB), called, make, more);
const RW = STGM.READWRITE | STGM.SHARE_EXCLUSIVE;

/** @param {WideProcess} process @param {number} at @param {string} text */
const name = (process, at, text)=>guestOf(process).writeWide(at, text);
/** Names in the memory of the arguments given. @param {number[]} words */
const named = (...words)=>(/** @type {WideProcess} */ process, /** @type {number} */ _,
    /** @type {Part} */ part)=>words.forEach(word=>name(process, part(word), `n${word}`));

const stream = (/** @type {WideProcess} */ process)=>
    madeBy(process, oleEnv(process).storage.CreateStreamOnHGlobal, 0, 1);
const bytes = (/** @type {WideProcess} */ process)=>
    madeBy(process, oleEnv(process).storage.CreateILockBytesOnHGlobal, 0, 1);
/** The property sets of a storage, and one of them. */
const propertySets = async(/** @type {WideProcess} */ process)=>
    madeBy(process, /** @type {any} */ (createPropertySetFunctions(oleEnv(process).ole))
        .StgCreatePropSetStg, await docfile(process), 0);
const FORMAT = '{0002E013-0000-0000-C000-000000000046}';
const CREATE_SET = 3;
const propertySet = async(/** @type {WideProcess} */ process)=>{
    const [format, out] = [process.allocateFar(16), process.allocateFar(8)];
    guestOf(process).setGuid(format, FORMAT);
    assert.equal(await process.call(await propertySets(process), CREATE_SET,
        [format, 0, 0, STGM.CREATE | RW, out]), 0);
    return guestOf(process).ptr(out);
};
/**
 * A set of the format the argument names, there to be opened.
 *
 * @param {WideProcess} process @param {number} sets @param {Part} part
 */
const oneSet = async(process, sets, part)=>{
    guestOf(process).setGuid(part(0), FORMAT);
    assert.equal(await process.call(sets, CREATE_SET, [part(0), 0, 0, STGM.CREATE | RW,
        process.allocateFar(8)]), 0);
};
/** Bytes to read, in a stream. */
const SET_SIZE = 6;
const sized = (/** @type {WideProcess} */ process, /** @type {number} */ made)=>
    process.call(made, SET_SIZE, [16, 0]);
const docfile = async(/** @type {WideProcess} */ process)=>{
    const { storage } = oleEnv(process);
    const on = await madeBy(process, storage.CreateILockBytesOnHGlobal, 0, 1);
    return madeBy(process, storage.StgCreateDocfileOnILockBytes, on, STGM.CREATE | RW, 0);
};
/**
 * A storage's method called on a name of the process's own.
 *
 * @param {WideProcess} process @param {number} storage @param {number} slot
 * @param {string} text @param {number[]} args
 */
const inside = async(process, storage, slot, text, ...args)=>{
    const at = process.allocateFar(64);
    name(process, at, text);
    const out = process.allocateFar(8);
    assert.equal(await process.call(storage, slot, [at, ...args, out]), 0, text);
    return process.memory.guest.ptr(out);
};
const CREATE_STREAM = 3;
const CREATE_STORAGE = 5;
const ENUM_ELEMENTS = 11;
const elements = async(/** @type {WideProcess} */ process)=>{
    const storage = await docfile(process);
    await inside(process, storage, CREATE_STREAM, 'one', RW, 0, 0);
    const out = process.allocateFar(8);
    assert.equal(await process.call(storage, ENUM_ELEMENTS, [0, 0, 0, out]), 0);
    return process.memory.guest.ptr(out);
};
const holder = (/** @type {'CreateDataAdviseHolder' | 'CreateOleAdviseHolder'} */ which)=>
    (/** @type {WideProcess} */ process)=>
        madeBy(process, createAdviseFunctions(oleEnv(process).ole)[which]);

const OLE_OBJECT = '{00000112-0000-0000-C000-000000000046}';
const REGISTER_OBJECT_BOUND = 3;
const CLSID_CATEGORIES = '{0002E005-0000-0000-C000-000000000046}';
/** A sink of the program's advised of the holder, after the arguments given. */
const advised = (/** @type {(number | ((process: WideProcess) => number))[]} */ ...first)=>
    (/** @type {WideProcess} */ process, /** @type {number} */ made)=>process.call(made, 3, [
        ...first.map(one=>(typeof one === 'number' ? one : one(process))),
        ...first.length > 0 ? [0] : [], process.base, process.allocateFar(8)]);
const ADVF_PRIMEFIRST = 2;

/** An object of the class a library registers, by one of its interfaces. */
const registered = (/** @type {(env: any) => void} */ register, /** @type {string} */ clsid,
    /** @type {string} */ iid)=>(/** @type {WideProcess} */ process)=>{
    const { ole } = oleEnv(process);
    register(ole);
    return ole.vtables.publish(ole.registry.create(clsid), iid);
};
const allocator = (/** @type {WideProcess} */ process)=>{
    const { ole } = oleEnv(process);
    return createTaskAllocator(ole);
};
/** The clipboard's data object, a DIB on the clipboard. */
const clipboard = async(/** @type {WideProcess} */ process)=>{
    const { ole } = oleEnv(process);
    for (const [call, ...args] of /** @type {[string, ...number[]][]} */ ([['OpenClipboard', 0],
        ['SetClipboardData', CF_DIB, ole.heap.allocate(44)], ['CloseClipboard']]))
    {
        ole.system('USER32.dll', call, args);
    }
    return madeBy(process, /** @type {any} */ (createClipboardFunctions(ole)).table
        .OleGetClipboard);
};
const moniker = (/** @type {string} */ which, /** @type {string[]} */ ...texts)=>
    (/** @type {WideProcess} */ process)=>{
        const names = texts.map(text=>{
            const at = process.allocateFar(64);
            name(process, at, text);
            return at;
        });
        const fns = /** @type {any} */ (createMonikerFunctions(oleEnv(process).ole));
        return madeBy(process, fns[which], ...names);
    };
const bindContext = (/** @type {WideProcess} */ process)=>
    madeBy(process, createMonikerFunctions(oleEnv(process).ole).CreateBindCtx, 0);
/** A FORMATETC of a DIB in an HGLOBAL. @param {WideProcess} process @param {number} at */
const dib = (process, at)=>{
    const guest = guestOf(process);
    const F = FORMATETC.at(guest.pointerSize);
    guest.set16(at + F.cfFormat, CF_DIB);
    guest.set32(at + F.dwAspect, 1);
    guest.set32(at + F.lindex, -1);
    guest.set32(at + F.tymed, 1);
    return at;
};
/** A one by one DIB in a STGMEDIUM. @param {WideProcess} process @param {number} at */
const picture = (process, at)=>{
    const guest = guestOf(process);
    const M = STGMEDIUM.at(guest.pointerSize);
    const block = oleEnv(process).ole.heap.allocate(44);
    guest.set32s(block, [40, 1, 1, 1 | 32 << 16, 0, 4, 0, 0, 0, 0, 0]);
    guest.set32(at + M.tymed, 1);
    guest.setPtr(at + M.value, block);
    return at;
};
const CF_DIB = 8;
/** The format, and the medium where it is given one, in the memory of the arguments. */
const formats = (/** @type {number} */ format, /** @type {number} */ medium = -1)=>
    (/** @type {WideProcess} */ process, /** @type {number} */ _, /** @type {Part} */ part)=>{
        dib(process, part(format));
        if (medium >= 0)
        {
            picture(process, part(medium));
        }
    };
/** The cache with a picture in it, by one of its interfaces. */
const cached = (/** @type {string} */ iid)=>async(/** @type {WideProcess} */ process)=>{
    const { ole } = oleEnv(process);
    const caches = createDataCaches({ ole, util: createOleUtil(ole),
        callFunction: async(entry, args)=>{
            [entry, ...args].forEach(one=>process.seen.add(Number(one)));
            return 1;
        } });
    const object = /** @type {any} */ (caches.create(0, CLSID_DIB));
    const cache = ole.publish(object, '{00000128-0000-0000-C000-000000000046}');
    assert.equal(await process.call(cache, SET_DATA, [dib(process, process.allocateFar(32)),
        picture(process, process.allocateFar(32)), 0]), 0);
    return ole.publish(object, iid);
};
const handled = (/** @type {string} */ iid)=>async(/** @type {WideProcess} */ process)=>{
    const { ole } = oleEnv(process);
    const util = createOleUtil(ole);
    const caches = createDataCaches({ ole, util, callFunction: async(entry, args)=>{
        [entry, ...args].forEach(one=>process.seen.add(Number(one)));
        return 1;
    } });
    const exports = /** @type {Record<string, { handler: Function }>} */ ({
        ...createOle2Functions(ole), ...createAdviseFunctions(ole) });
    const handlers = createDefaultHandlers({ ole, util, caches,
        callExport: async(which, _, args)=>(await exports[which].handler(...[args([])])) | 0 });
    const out = process.allocateFar(8);
    assert.equal(await handlers.create('{9474BA1A-258B-490B-BC13-516E9239ACE0}', 0, 1, 0, iid, out,
        ole.callerThread()), 0);
    return process.memory.guest.ptr(out);
};
const CLSID_DIB = '{00000316-0000-0000-C000-000000000046}';
/** IOleCache::SetData and IRunnableObject::Run. */
const SET_DATA = 7;
const RUN = 4;
/** The same with its server, an object of the program's, running. */
const running = (/** @type {string} */ iid)=>async(/** @type {WideProcess} */ process)=>{
    const { ole } = oleEnv(process);
    const object = process.vtables.objectAt(await handled(RUNNABLE)(process));
    assert.equal(await process.call(ole.publish(object, RUNNABLE), RUN, [0]), 0);
    return ole.publish(object, iid);
};
const RUNNABLE = '{00000126-0000-0000-C000-000000000046}';

const INTERFACES = await Promise.all([
    interfaceOf('IStream', stream, { given: {
        Read: [[P, 4, P]], Write: [[P, 4, P]], Seek: [[0, 0, P]],
        CopyTo: [[P, 4, P, P]],
    }, before: { Read: sized, CopyTo: sized } }),
    interfaceOf('ILockBytes', bytes, { given: {
        ReadAt: [[0, P, 4, P]], WriteAt: [[0, P, 4, P]],
    }, before: { ReadAt: sized } }),
    interfaceOf('IStorage', docfile, { given: {
        CreateStream: [[P, STGM.CREATE | RW, 0, 0, P]],
        CreateStorage: [[P, STGM.CREATE | RW, 0, 0, P]],
        OpenStream: [[P, 0, RW, 0, P]], OpenStorage: [[P, 0, RW, 0, 0, P]],
        CopyTo: [[0, 0, 0, P], [1, P, 0, P]],
        MoveElementTo: [[P, P, P, 1]], EnumElements: [[0, 0, 0, P]],
        SetElementTimes: [[P, P, P, P]],
    }, before: {
        CreateStream: named(0), CreateStorage: named(0),
        OpenStream: async(process, storage, part)=>{
            await inside(process, storage, CREATE_STREAM, 'n0', RW, 0, 0);
            named(0)(process, 0, part);
        },
        OpenStorage: async(process, storage, part)=>{
            await inside(process, storage, CREATE_STORAGE, 'n0', RW, 0, 0);
            named(0)(process, 0, part);
        },
        MoveElementTo: async(process, storage, part)=>{
            await inside(process, storage, CREATE_STREAM, 'n0', RW, 0, 0);
            named(0, 2)(process, 0, part);
        },
        SetElementTimes: async(process, storage, part)=>{
            await inside(process, storage, CREATE_STORAGE, 'n0', RW, 0, 0);
            named(0)(process, 0, part);
        },
        RenameElement: async(process, storage, part)=>{
            await inside(process, storage, CREATE_STREAM, 'n0', RW, 0, 0);
            named(0, 1)(process, 0, part);
        },
    } }),
    interfaceOf('IEnumSTATSTG', elements),
    interfaceOf('IDataAdviseHolder', holder('CreateDataAdviseHolder'), { given: {
        Advise: [[P, P, ADVF_PRIMEFIRST, P, P]],
    }, before: { SendOnDataChange: advised(0, process=>process.allocateFar(32)) } }),
    interfaceOf('IOleAdviseHolder', holder('CreateOleAdviseHolder'), {
        before: { SendOnRename: advised() } }),
    interfaceOf('IMalloc', allocator),
    interfaceOf('ICatRegister', registered(registerComponentCategories, CLSID_CATEGORIES,
        '{0002E012-0000-0000-C000-000000000046}')),
    interfaceOf('ICatInformation', registered(registerComponentCategories, CLSID_CATEGORIES,
        '{0002E013-0000-0000-C000-000000000046}'), { before: {
        // A category of the zeros its GUID is read as, with a description.
        GetCategoryDesc: async process=>{
            const { ole } = oleEnv(process);
            const { key } = ole.hive.create(ole.hive.root(0x80000000),
                'Component Categories\\{00000000-0000-0000-0000-000000000000}');
            ole.hive.setValue(key, '0', 1, Uint8Array.of(0x61, 0));
        },
    } }),
    interfaceOf('IDataObject of the clipboard', clipboard,
        { before: { GetDataHere: formats(0, 1) } }),
    interfaceOf('IBindCtx', bindContext, { before: {
        RevokeObjectBound: (process, context, part)=>
            process.call(context, REGISTER_OBJECT_BOUND, [part(0)]),
    } }),
    interfaceOf('IMoniker of an item', moniker('CreateItemMoniker', '!', 'one'), { given: {
        GetDisplayName: [[P, 0, P]], IsRunning: [[P, P, P], [P, 0, P]],
    } }),
    interfaceOf('IMoniker of a file', moniker('CreateFileMoniker', 'C:\\one\\two'), { given: {
        GetDisplayName: [[P, 0, P]], GetTimeOfLastChange: [[P, 0, P]],
        IsRunning: [[P, 0, 0], [0, 0, P]], BindToStorage: [[P, 0, P, P]],
    }, before: {
        BindToStorage: (process, _, part)=>guestOf(process).setGuid(part(2),
            '{0000000B-0000-0000-C000-000000000046}'),
    } }),
    interfaceOf('IPropertySetStorage', propertySets, { given: {
        Create: [[P, P, 0, STGM.CREATE | RW, P]], Open: [[P, RW, P]],
    }, before: { Open: oneSet, Delete: oneSet } }),
    interfaceOf('IPropertyStorage', propertySet, { before: {
        // By identifier, and a name for one a program may name.
        ReadMultiple: (process, _, part)=>guestOf(process).set32(part(1), 1),
        WritePropertyNames: (process, _, part)=>{
            const guest = guestOf(process);
            guest.set32(part(1), 5);
            guest.setPtr(part(2), process.allocateFar(8));
        },
    } }),
    interfaceOf('IOleCache2', cached('{00000128-0000-0000-C000-000000000046}'),
        { before: { SetData: formats(0, 1) } }),
    interfaceOf('IOleCacheControl', cached('{00000129-0000-0000-C000-000000000046}')),
    interfaceOf('IDataObject of a cache', cached('{0000010E-0000-0000-C000-000000000046}'),
        { before: { GetData: formats(0), SetData: formats(0, 1) } }),
    interfaceOf('IViewObject2', cached('{00000127-0000-0000-C000-000000000046}'), { given: {
        Draw: [[1, -1, P, P, 0, 1, P, P, P, 0]], GetExtent: [[1, -1, P, P]],
    } }),
    interfaceOf('IPersistStorage of a cache', cached('{0000010A-0000-0000-C000-000000000046}')),
    interfaceOf('IOleObject', handled(OLE_OBJECT), { only: ['SetClientSite', 'GetClientSite',
        'SetHostNames', 'GetMoniker', 'EnumVerbs', 'GetUserClassID', 'GetUserType', 'GetExtent',
        'Advise', 'EnumAdvise', 'GetMiscStatus'] }),
    interfaceOf('IOleObject that runs', running(OLE_OBJECT)),
    interfaceOf('IDataObject that runs', running('{0000010E-0000-0000-C000-000000000046}')),
    interfaceOf('IRunnableObject', handled(RUNNABLE)),
    interfaceOf('IPersistStorage of a handler', handled('{0000010A-0000-0000-C000-000000000046}')),
]);

/** @param {string} why @param {string[]} names */
const because = (why, ...names)=>Object.fromEntries(names.map(one=>[one, why]));
const of = (/** @type {string} */ one, /** @type {string[]} */ ...names)=>
    names.map(argument=>`${one}.${argument}`);
/** Arguments no method reads, and why. @type {Record<string, string>} */
const UNREAD = {
    ...because('reserved: a program passes NULL', 'IStorage.OpenStream reserved1',
        'IStorage.EnumElements reserved2', 'IStorage.OpenStorage pstgPriority'),
    ...because('looked for among the storages made here, by its whole address',
        'IStorage.CopyTo pstgDest', 'IStorage.MoveElementTo pstgDest'),
    ...because('exclusions are not made, which is said', 'IStorage.CopyTo rgiidExclude',
        'IStorage.CopyTo snbExclude', 'IStorage.OpenStorage snbExclude'),
    ...because('answered E_NOTIMPL, as Windows answers it', ...of('IDataObject of a cache',
        'DAdvise pAdvSink', 'DAdvise pdwConnection', 'DAdvise pformatetc',
        'EnumDAdvise ppenumAdvise', 'EnumFormatEtc ppenumFormatEtc',
        'GetCanonicalFormatEtc pformatectIn', 'GetCanonicalFormatEtc pformatetcOut',
        'GetDataHere pformatetc', 'GetDataHere pmedium'),
    ...of('IDataObject of the clipboard', 'DAdvise pAdvSink', 'DAdvise pdwConnection',
        'DAdvise pformatetc', 'EnumDAdvise ppenumAdvise', 'SetData pformatetc',
        'SetData pmedium'), ...of('IViewObject2', 'GetColorSet ppColorSet',
        'GetColorSet ptd', 'GetColorSet pvAspect')),
    ...because('reserved: a program passes NULL', 'IOleCache2.UpdateCache pReserved',
        ...of('IViewObject2', 'Draw pvAspect', 'Freeze pvAspect')),
    ...because('compared with the monikers made here, by its whole address',
        ...of('IMoniker of an item', 'IsEqual pmkOtherMoniker', 'CommonPrefixWith pmkOther',
            'IsRunning pmkNewlyRunning'), 'IMoniker of a file.IsEqual pmkOtherMoniker'),
    ...because('nothing to do with what the moniker answers', ...of('IMoniker of an item',
        'RelativePathTo pmkOther', 'GetDisplayName pbc', 'GetDisplayName pmkToLeft',
        'Reduce pbc', 'Reduce ppmkToLeft'), ...of('IMoniker of a file', 'GetDisplayName pbc',
        'Reduce pbc', 'Reduce ppmkToLeft'), 'IRunnableObject.Run pbc'),
    ...because('a file moniker has nothing to its left', ...of('IMoniker of a file',
        'BindToStorage pmkToLeft', 'GetDisplayName pmkToLeft',
        'GetTimeOfLastChange pmkToLeft', 'IsRunning pmkToLeft', 'ParseDisplayName pmkToLeft')),
    ...because('a metafile\'s own bounds, of which a DIB has none',
        'IViewObject2.Draw lprcWBounds'),
    ...because('no target device is drawn for', ...of('IViewObject2', 'Draw ptd',
        'GetExtent ptd')),
    ...because('an access time is not kept', 'IStorage.SetElementTimes patime'),
};

test('no OLE method cuts an address past 4 GiB, or takes one for null', async()=>{
    const { wrong, reached } = await wrongAddresses(INTERFACES, UNREAD, 8, PAST_4_GIB);
    assert.deepEqual(wrong, []);
    assert.ok(reached > 40, `${reached} arguments`);
});

test('a 32-bit program\'s OLE pointers above 2 GiB are its own', async()=>{
    const { wrong } = await wrongAddresses(INTERFACES, UNREAD, 4, 0x90000000);
    assert.deepEqual(wrong, []);
});

for (const pointerSize of /** @type {const} */ ([4, 8]))
{
    test(`an enumerator lays its monikers down a pointer apart, ${pointerSize * 8}-bit`, async()=>{
        const process = processAt(pointerSize, 0x90000000);
        const guest = guestOf(process);
        const [left, right] = [await moniker('CreateItemMoniker', '!', 'one')(process),
            await moniker('CreateItemMoniker', '!', 'two')(process)];
        const whole = await madeBy(process, /** @type {any} */ (createMonikerFunctions(
            oleEnv(process).ole)).CreateGenericComposite, left, right);
        const slot = slotOf(process, whole, 'Enum');
        const out = process.allocateFar(8);
        assert.equal(await process.call(whole, slot, [1, out]), 0);
        const [array, count] = [process.allocateFar(32), process.allocateFar(8)];
        guest.fill(array, 0xee, 32);
        const NEXT = 3;
        assert.equal(await process.call(guest.ptr(out), NEXT, [2, array, count]), 0);
        assert.deepEqual([guest.ptr(array), guest.ptr(array + pointerSize), guest.u32(count)],
            [left, right, 2]);
        process.end();
    });
}
