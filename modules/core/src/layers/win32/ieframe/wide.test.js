/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The WebBrowser control with every address past 4 GiB: no method cuts one or takes it for null.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { processAt, wrongAddresses } from '../../graphics/seam/wide.fixture.js';
import { methodsOf, oleEnv, programOf, slotOf } from '../ole32/wide-ole.fixture.js';
import { partsOf } from '../../../system/signature.js';
import { createIeframe } from './functions.js';
import { CLSID_WEB_BROWSER, INTERFACES as TABLES } from './layout.js';

/** @typedef {import('../../graphics/seam/wide.fixture.js').WideProcess} WideProcess */
/** @typedef {(process: any, pointer: number, part: (word: number) => number) => unknown} Before */

const PAST_4_GIB = 2 ** 32 + 0x20000000;
const ABOVE_2_GIB = 0x90000000;

/** The control, by one of its interfaces. @param {string} iid */
const control = iid=>(/** @type {WideProcess} */ process)=>{
    const { ole } = oleEnv(process);
    if (!ole.registry.isRegistered(CLSID_WEB_BROWSER))
    {
        const { guest, call } = programOf(process);
        createIeframe(/** @type {any} */ ({ guest, registry: ole.registry, vtables: ole.vtables,
            heap: ole.heap, callerThread: ()=>undefined,
            callGuest: (/** @type {any} */ { entry, args })=>call(entry, args),
            system: (/** @type {string} */ _, /** @type {string} */ name,
                /** @type {number[]} */ args)=>(name === 'SysAllocStringLen'
                ? ole.heap.allocate(args[1] * 2 + 6) + 4 : 1) }));
    }
    return ole.publish(ole.registry.create(CLSID_WEB_BROWSER), iid);
};
const interfaceOf = (/** @type {string} */ called, /** @type {(process: any) => any} */ make,
    /** @type {import('../ole32/wide-ole.fixture.js').Calls} */ more = {})=>
    methodsOf(processAt(8, PAST_4_GIB), called, make, more);
/** The methods the control refuses (E_NOTIMPL and its like) or takes and does nothing at. */
const REFUSED = /** @type {Record<string, string[]>} */ ({
    IWebBrowser2: ['GetTypeInfo', 'GetIDsOfNames', 'Invoke', 'Refresh2', 'ClientToWindow',
        'PutProperty', 'GetProperty', 'QueryStatusWB', 'ExecWB', 'ShowBrowserBar'],
    IOleObject: ['SetHostNames', 'SetMoniker', 'GetMoniker', 'InitFromData', 'GetClipboardData',
        'GetUserType', 'SetColorScheme'],
    IOleInPlaceActiveObject: ['TranslateAccelerator', 'ResizeBorder'],
    IOleControl: ['GetControlInfo', 'OnMnemonic'],
    IViewObject2: ['Draw', 'GetColorSet', 'Freeze', 'GetExtent'],
    IPersistStreamInit: ['Load', 'Save', 'GetSizeMax'],
    IPersistStorage: ['InitNew', 'Load', 'Save', 'SaveCompleted'],
    IConnectionPointContainer: ['EnumConnectionPoints'],
    IOleCommandTarget: ['QueryStatus', 'Exec'],
});
/** Kept until GetAdvise hands it back. @type {Before} */
const advised = (process, on)=>
    process.call(on, slotOf(process, on, 'SetAdvise'), [1, 0, process.allocateFar(8)]);
const INTERFACES = Object.entries(TABLES).map(([name, { iid, methods }])=>
    interfaceOf(name, control(iid), { before: { GetAdvise: advised },
        only: methods.map(sig=>partsOf(sig).name).filter(one=>!REFUSED[name]?.includes(one)) }));
/** Arguments no method reads, and why. @type {Record<string, string>} */
const UNREAD = Object.fromEntries([
    ...['Navigate', 'Navigate2'].flatMap(one=>['Flags', 'TargetFrameName', 'PostData', 'Headers']
        .map(argument=>[`IWebBrowser2.${one} ${argument}`, 'nothing is fetched to use it for'])),
    ['IWebBrowser2.get_Busy pBusy', 'E_FAIL before the control has a site, as IE answers'],
    ['IOleObject.DoVerb lpmsg', 'no verb looks at the message'],
    ['IOleInPlaceObject.SetObjectRects lprcClipRect', 'the window is clipped by its parent'],
    ['IServiceProvider.QueryService guidService', 'the control offers no service'],
    ['IServiceProvider.QueryService riid', 'the control offers no service'],
    ['IViewObject2.SetAdvise pAdvSink', 'kept, and handed back by GetAdvise'],
]);

test('no method of the WebBrowser cuts an address past 4 GiB, or takes one for null', async()=>{
    assert.deepEqual((await wrongAddresses(await Promise.all(INTERFACES), UNREAD, 8,
        PAST_4_GIB)).wrong, []);
});

test('a 32-bit program\'s pointers above 2 GiB are its own', async()=>{
    assert.deepEqual((await wrongAddresses(await Promise.all(INTERFACES), UNREAD, 4,
        ABOVE_2_GIB)).wrong, []);
});
