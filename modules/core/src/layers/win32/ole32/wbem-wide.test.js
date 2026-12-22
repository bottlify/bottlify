/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * WMI with every address past 4 GiB: no method cuts one, and an instance's string, number and
 * array are read as the process lays a VARIANT and a SAFEARRAY out.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { processAt, wrongAddresses } from '../../graphics/seam/wide.fixture.js';
import { WINDOWS_VERSIONS } from '../kernel32/versions.js';
import { CLSID_WBEM_LOCATOR, IID_IWBEM_LOCATOR, registerWbemClasses } from './wbem.js';
import { guestOf, methodsOf, oleEnv, slotOf } from './wide-ole.fixture.js';

/** @typedef {import('../../graphics/seam/wide.fixture.js').WideProcess} WideProcess */

const PAST_4_GIB = 2 ** 32 + 0x20000000;
const ABOVE_2_GIB = 0x90000000;

/** @param {WideProcess} process @param {string} text */
const wide = (process, text)=>{
    const at = process.allocateFar(text.length * 2 + 2);
    guestOf(process).writeWide(at, text);
    return at;
};
/**
 * @param {WideProcess} process @param {number} on @param {string} name @param {number[]} args
 */
const call = async(process, on, name, ...args)=>
    (await process.call(on, slotOf(process, on, name), args)) | 0;
const locator = (/** @type {WideProcess} */ process)=>{
    const { ole } = oleEnv(process);
    if (!ole.registry.isRegistered(CLSID_WBEM_LOCATOR))
    {
        registerWbemClasses({ registry: ole.registry, vtables: ole.vtables, heap: ole.heap,
            guest: guestOf(process), windows: WINDOWS_VERSIONS.winxp });
    }
    return ole.publish(ole.registry.create(CLSID_WBEM_LOCATOR), IID_IWBEM_LOCATOR);
};
const services = async(/** @type {WideProcess} */ process)=>{
    const out = process.allocateFar(8);
    assert.equal(await call(process, locator(process), 'ConnectServer',
        wide(process, 'root\\cimv2'), 0, 0, 0, 0, 0, 0, out), 0);
    return guestOf(process).ptr(out);
};
const enumerator = (name = 'Win32_SystemSlot')=>async(/** @type {WideProcess} */ process)=>{
    const out = process.allocateFar(8);
    assert.equal(await call(process, await services(process), 'CreateInstanceEnum',
        wide(process, name), 0, 0, out), 0);
    return guestOf(process).ptr(out);
};
const instance = (name = 'Win32_SystemSlot')=>async(/** @type {WideProcess} */ process)=>{
    const [objects, returned] = [process.allocateFar(8), process.allocateFar(4)];
    assert.equal(await call(process, await enumerator(name)(process), 'Next', 0, 1, objects,
        returned), 0);
    return guestOf(process).ptr(objects);
};
/** Text in the memory of the first arguments. @param {string[]} texts */
const named = (...texts)=>(/** @type {any} */ process, /** @type {number} */ _,
    /** @type {any} */ part)=>texts.forEach((text, word)=>
    guestOf(process).writeWide(part(word), text));

const interfaceOf = (/** @type {string} */ called, /** @type {(process: any) => any} */ make,
    /** @type {import('./wide-ole.fixture.js').Calls} */ more = {})=>
    methodsOf(processAt(8, PAST_4_GIB), called, make, more);
const INTERFACES = [
    interfaceOf('IWbemLocator', locator, { before: { ConnectServer: named('root\\cimv2') } }),
    interfaceOf('IWbemServices', services, { before: { CreateInstanceEnum: named('Win32_BIOS'),
        ExecQuery: named('WQL', 'select * from Win32_BIOS') },
    only: ['CreateInstanceEnum', 'ExecQuery'] }),
    interfaceOf('IEnumWbemClassObject', enumerator(), { only: ['Next'] }),
    interfaceOf('IWbemClassObject', instance(), { before: { Get: named('Tag') },
        only: ['Get'] }),
];
/** Arguments no method reads, and why. @type {Record<string, string>} */
const UNREAD = Object.fromEntries(['IWbemLocator.ConnectServer strUser',
    'IWbemLocator.ConnectServer strPassword', 'IWbemLocator.ConnectServer strLocale',
    'IWbemLocator.ConnectServer strAuthority', 'IWbemLocator.ConnectServer pCtx',
    'IWbemServices.CreateInstanceEnum pCtx', 'IWbemServices.ExecQuery pCtx',
].map(one=>[one, 'the machine is the program\'s own: no user, and no context changes it']));

test('no method of WMI cuts an address past 4 GiB, or takes one for null', async()=>{
    assert.deepEqual((await wrongAddresses(await Promise.all(INTERFACES), UNREAD, 8,
        PAST_4_GIB)).wrong, []);
});

test('a 32-bit program\'s pointers above 2 GiB are its own', async()=>{
    assert.deepEqual((await wrongAddresses(await Promise.all(INTERFACES), UNREAD, 4,
        ABOVE_2_GIB)).wrong, []);
});

for (const [width, base] of /** @type {[4 | 8, number][]} */ ([[4, ABOVE_2_GIB],
    [8, PAST_4_GIB]]))
{
    // VARIANT and SAFEARRAY as oaidl.h's compilers lay them out.
    const [VARIANT, DATA, BOUNDS] = width === 8 ? [24, 16, 24] : [16, 12, 16];
    test(`a property is read out of the process's own VARIANT, ${width * 8}-bit`, async()=>{
        const process = processAt(width, base);
        const guest = guestOf(process);
        const slot = await instance()(process);
        const value = process.allocateFar(VARIANT);
        const get = async(/** @type {string} */ name)=>{
            guest.fill(value, 0xee, VARIANT);
            assert.equal(await call(process, slot, 'Get', wide(process, name), 0, value, 0, 0), 0);
            assert.deepEqual([...guest.snapshot(value + 2, 6)], Array(6).fill(0));
            return { vt: guest.u16(value), at: value + 8 };
        };
        const [VT_I4, VT_BSTR, VT_BOOL, VT_ARRAY] = [3, 8, 11, 0x2000];
        const tag = await get('Tag');
        assert.equal(tag.vt, VT_BSTR);
        assert.equal(guest.wstr(guest.ptr(tag.at), 64), 'System Slot 0');
        const usage = await get('CurrentUsage');
        assert.deepEqual([usage.vt, guest.u32(usage.at)], [VT_I4, 5]);
        assert.deepEqual([(await get('Shared')).vt, guest.u16(value + 8)], [VT_BOOL, 0]);
        const kinds = await get('ConnectorType');
        assert.equal(kinds.vt, VT_ARRAY | VT_I4);
        const array = guest.ptr(kinds.at);
        assert.deepEqual([guest.u16(array), guest.u32(array + 4), guest.u32(array + BOUNDS),
            guest.u32(guest.ptr(array + DATA))], [1, 4, 1, 2]);
        process.end();
    });

    test(`instances asked for together are a pointer apart, ${width * 8}-bit`, async()=>{
        const process = processAt(width, base);
        const guest = guestOf(process);
        const [objects, returned] = [process.allocateFar(4 * width), process.allocateFar(4)];
        guest.fill(objects, 0xee, 4 * width);
        const WBEM_S_FALSE = 1;
        const found = await enumerator('Win32_SystemSlot')(process);
        assert.equal(await call(process, found, 'Next', 0, 4, objects, returned), WBEM_S_FALSE);
        assert.equal(guest.u32(returned), 1);
        assert.ok(guest.ptr(objects) >= base);
        assert.equal(guest.u8(objects + width), 0xee, 'nothing past the one there is');
        process.end();
    });
}
