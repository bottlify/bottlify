/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * URL monikers and the security manager with every address past 4 GiB: no method cuts one or
 * takes it for null.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { processAt, wrongAddresses } from '../../graphics/seam/wide.fixture.js';
import { createComObject } from '../ole32/objects.js';
import { guestOf, madeBy, methodsOf, oleEnv, programOf, slotOf } from '../ole32/wide-ole.fixture.js';
import { createUrlMonikers } from './monikers.js';
import { createSecurityManager } from './security.js';

/** @typedef {import('../../graphics/seam/wide.fixture.js').WideProcess} WideProcess */
/** @typedef {(process: any, pointer: number, part: (word: number) => number) => unknown} Before */

const PAST_4_GIB = 2 ** 32 + 0x20000000;
const ABOVE_2_GIB = 0x90000000;
const IID_ISTREAM = '{0000000C-0000-0000-C000-000000000046}';

const hostOf = (/** @type {WideProcess} */ process)=>{
    const { ole } = oleEnv(process);
    const { guest, call } = programOf(process);
    return /** @type {any} */ ({ guest, heap: ole.heap, vtables: ole.vtables, call,
        makeObject: createComObject, callerThread: ()=>0,
        // An export's last argument is where the object it makes goes.
        system: (/** @type {string} */ _library, /** @type {string} */ _name,
            /** @type {number[]} */ args)=>guest.setPtr(args[args.length - 1], process.base) ?? 0,
    });
};
const url = (/** @type {WideProcess} */ process)=>{
    const at = process.allocateFar(64);
    guestOf(process).writeWide(at, 'file:///C:/a.txt');
    return at;
};
const moniker = (/** @type {WideProcess} */ process)=>
    madeBy(process, createUrlMonikers(hostOf(process)).CreateURLMoniker, 0, url(process));
const security = async(/** @type {WideProcess} */ process)=>{
    const out = process.allocateFar(8);
    const { CoInternetCreateSecurityManager: make } = createSecurityManager(hostOf(process));
    assert.equal(make.handler([0, out, 0]) | 0, 0);
    return guestOf(process).ptr(out);
};
const zones = async(/** @type {WideProcess} */ process)=>{
    const out = process.allocateFar(8);
    const { CoInternetCreateZoneManager: make } = createSecurityManager(hostOf(process));
    assert.equal(make.handler([0, out, 0]) | 0, 0);
    return guestOf(process).ptr(out);
};
/** @type {Before} */
const room = (process, _, part)=>guestOf(process).set32(part(2), 4096);

const interfaceOf = (/** @type {string} */ called, /** @type {(process: any) => any} */ make,
    /** @type {import('../ole32/wide-ole.fixture.js').Calls} */ more = {})=>
    methodsOf(processAt(8, PAST_4_GIB), called, make, more);
/** The methods a URL moniker answers; it refuses the rest, which is said. */
const ANSWERED = ['GetClassID', 'BindToStorage', 'Reduce', 'Enum', 'Hash', 'Inverse',
    'GetDisplayName', 'IsSystemMoniker'];
const INTERFACES = [
    interfaceOf('IMoniker', moniker, { only: ANSWERED, before: { BindToStorage: (process, _, part)=>
        guestOf(process).setGuid(part(2), IID_ISTREAM) } }),
    interfaceOf('IInternetZoneManager', zones, {
        only: ['GetZoneAttributes', 'GetZoneActionPolicy'],
        given: { GetZoneActionPolicy: [[0, 0, null, 4, 0]] } }),
    interfaceOf('IInternetSecurityManager', security, {
        only: ['GetSecuritySite', 'MapUrlToZone', 'GetSecurityId', 'ProcessUrlAction',
            'GetZoneMappings'],
        given: { ProcessUrlAction: [[null, 0, null, 4, null, 0, 0, 0]] },
        before: { GetSecurityId: room } }),
];
/** Arguments no method reads, and why. @type {Record<string, string>} */
const UNREAD = Object.fromEntries([
    ...['BindToStorage pmkToLeft', 'Reduce pbc', 'Reduce ppmkToLeft', 'GetDisplayName pbc',
        'GetDisplayName pmkToLeft'].map(argument=>[`IMoniker.${argument}`,
        'a URL is whole by itself: nothing to its left, and no context, changes it']),
    ['IInternetSecurityManager.ProcessUrlAction pContext', 'an action is judged by its URL'],
]);

test('no method of urlmon cuts an address past 4 GiB, or takes one for null', async()=>{
    assert.deepEqual((await wrongAddresses(await Promise.all(INTERFACES), UNREAD, 8,
        PAST_4_GIB)).wrong, []);
});

test('a moniker is told by its whole address, and a site is handed back whole', async()=>{
    const process = processAt(8, PAST_4_GIB);
    const guest = guestOf(process);
    const own = await moniker(process);
    const equal = async(/** @type {number} */ other)=>
        await process.call(own, slotOf(process, own, 'IsEqual'), [other]) | 0;
    assert.equal(await equal(own), 0);
    assert.equal(await equal(own + 2 ** 32), 1);
    const manager = await security(process);
    const [site, out] = [process.allocateFar(8), process.allocateFar(8)];
    const call = (/** @type {string} */ name, /** @type {number} */ argument)=>
        process.call(manager, slotOf(process, manager, name), [argument]);
    assert.equal(await call('SetSecuritySite', site) | 0, 0);
    assert.equal(await call('GetSecuritySite', out) | 0, 0);
    assert.equal(guest.ptr(out), site);
    process.end();
});

test('a 32-bit program\'s pointers above 2 GiB are its own', async()=>{
    assert.deepEqual((await wrongAddresses(await Promise.all(INTERFACES), UNREAD, 4,
        ABOVE_2_GIB)).wrong, []);
});
