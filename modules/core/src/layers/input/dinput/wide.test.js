/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * DirectInput's objects with every address past 4 GiB: no method cuts one or takes it for null,
 * and an action map and application data are read as the process lays them out.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { processAt, wrongAddresses } from '../../graphics/seam/wide.fixture.js';
import {
    guestOf, methodsOf, oleEnv, programOf, slotOf,
} from '../../win32/ole32/wide-ole.fixture.js';
import { createDirectInput } from './seam.js';

/** @typedef {import('../../graphics/seam/wide.fixture.js').WideProcess} WideProcess */
/** @typedef {(word: number) => number} Part  an argument's memory */
/** @typedef {(process: any, pointer: number, part: Part) => unknown} Before */
/** @typedef {(process: any, pointer: number, part: Part) => Promise<void>} Later */

const PAST_4_GIB = 2 ** 32 + 0x20000000;
const ABOVE_2_GIB = 0x90000000;

const KEYBOARD = '{6F1D2B61-D5A0-11CF-BFC7-444553540000}';
const IID = { ROOT8: '{BF798031-483A-4DA2-AA99-5D64ED369700}',
    ROOT7: '{9A4CB685-236D-11D3-8E9D-00C04F6844AE}',
    DEVICE8: '{54D41081-DC15-4833-A41B-748F73A38179}',
    FACTORY: '{00000001-0000-0000-C000-000000000046}' };
const DIK_A = 0x1e;

/** @type {WeakMap<WideProcess, any>} */
const made = new WeakMap();
/** DirectInput in `process`. @param {WideProcess} process */
const dinput = process=>{
    const known = made.get(process);
    if (known)
    {
        return known;
    }
    const { ole } = oleEnv(process);
    const { guest, call } = programOf(process);
    const input = createDirectInput(/** @type {any} */ ({ guest, now: ()=>1000,
        publishInterface: ole.vtables.publish, allocate: ole.heap.allocate, callGuest: call,
        pointerSize: guest.pointerSize }));
    made.set(process, input);
    return input;
};
/** @param {any} process @param {string} iid */
const guid = (process, iid)=>{
    const at = process.allocateFar(16);
    guestOf(process).setGuid(at, iid);
    return at;
};
const root = async(/** @type {WideProcess} */ process)=>{
    const out = process.allocateFar(8);
    assert.equal(await dinput(process).libraries['DINPUT8.dll'].DirectInput8Create.handler(
        [1, 0x800, guid(process, IID.ROOT8), out, 0]) | 0, 0);
    return guestOf(process).ptr(out);
};
const legacy = async(/** @type {WideProcess} */ process)=>{
    const out = process.allocateFar(8);
    assert.equal(await dinput(process).libraries['DINPUT.dll'].DirectInputCreateEx.handler(
        [1, 0x700, guid(process, IID.ROOT7), out, 0]) | 0, 0);
    return guestOf(process).ptr(out);
};
/** @param {any} process @param {number} on @param {string} name @param {number[]} args */
const call = async(process, on, name, ...args)=>
    (await process.call(on, slotOf(process, on, name), args)) | 0;
const keyboard = async(/** @type {WideProcess} */ process)=>{
    const out = process.allocateFar(8);
    assert.equal(await call(process, await root(process), 'CreateDevice',
        guid(process, KEYBOARD), out, 0), 0);
    return guestOf(process).ptr(out);
};
/** Two keys' bytes, in a DIDATAFORMAT at the process's width. @param {any} process @param {number} at */
const twoKeys = (process, at)=>{
    const guest = guestOf(process);
    const [size, entry, entries] = guest.pointerSize === 8 ? [32, 24, 24] : [24, 16, 20];
    const objects = process.allocateFar(2 * entry);
    guest.set32s(at, [size, entry, 2, 4, 2]);
    guest.setPtr(at + entries, objects);
    [DIK_A, DIK_A + 1].forEach((key, index)=>{
        // Any object where no GUID is named: a button (DIDFT_BUTTON) of that instance.
        guest.set32s(objects + index * entry + guest.pointerSize, [index, 0x0c | key << 8, 0]);
    });
    return at;
};
const formatted = async(/** @type {WideProcess} */ process)=>{
    const device = await keyboard(process);
    assert.equal(await call(process, device, 'SetDataFormat',
        twoKeys(process, process.allocateFar(40))), 0);
    return device;
};
/** A DIPROPDWORD header for the whole device. @type {Before} */
const property = (process, _, part)=>guestOf(process).set32s(part(1), [20, 16, 0, 0]);
/** Taken, with room for eight events. @type {Later} */
const taken = async(process, on)=>{
    const at = process.allocateFar(24);
    guestOf(process).set32s(at, [20, 16, 0, 0, 8]);
    assert.equal(await call(process, on, 'SetProperty', 1, at), 0);
    assert.equal(await call(process, on, 'Acquire'), 0);
    dinput(process).post({ kind: 'key', code: DIK_A, down: true });
};
/** And an event waiting, with room asked for it. @type {Later} */
const pressed = async(process, on, part)=>{
    await taken(process, on, part);
    guestOf(process).set32(part(2), 2);
};
/**
 * A DIACTIONFORMATW of one action, the keyboard's A key, its application data `data`.
 *
 * @param {any} process @param {number} at @param {number} data
 */
const actionMap = (process, at, data)=>{
    const guest = guestOf(process);
    const long = guest.pointerSize === 8;
    const actions = process.allocateFar(48);
    guest.setPtr(actions, data);
    guest.set32(actions + guest.pointerSize, 0x81000400 | DIK_A);
    guest.set32s(at, [long ? 0x258 : 0x24c, long ? 48 : 40, 4, 1]);
    guest.setPtr(at + 0x10, actions);
    guest.setGuid(at + 0x10 + guest.pointerSize, KEYBOARD);
    guest.set32(at + (long ? 0x2c : 0x28), 8);
    return at;
};
/** An action map in the argument's memory. @param {number} word @returns {Before} */
const mapAt = word=>(process, _, part)=>actionMap(process, part(word), 1);
const interfaceOf = (/** @type {string} */ called, /** @type {(process: any) => any} */ make,
    /** @type {import('../../win32/ole32/wide-ole.fixture.js').Calls} */ more = {})=>
    methodsOf(processAt(8, PAST_4_GIB), called, make, more);
const INTERFACES = [
    interfaceOf('IDirectInput8W', root, { before: {
        CreateDevice: (process, _, part)=>guestOf(process).setGuid(part(0), KEYBOARD),
        EnumDevicesBySemantics: mapAt(1) }, given: { EnumDevices: [[0, null, null, 0]],
        EnumDevicesBySemantics: [[null, null, null, null, 0]] } }),
    interfaceOf('IDirectInput7W', legacy, { only: ['CreateDeviceEx'], before: {
        CreateDeviceEx: (process, _, part)=>guestOf(process).setGuid(part(0), KEYBOARD) } }),
    interfaceOf('IDirectInputDevice8W', formatted, { before: { GetProperty: property,
        SetProperty: property, GetDeviceState: taken, GetDeviceData: pressed,
        SetDataFormat: (process, _, part)=>twoKeys(process, part(0)),
        GetCapabilities: (process, _, part)=>guestOf(process).set32(part(0), 44),
        GetDeviceInfo: (process, _, part)=>guestOf(process).set32(part(0), 1100),
        GetObjectInfo: (process, _, part)=>guestOf(process).set32(part(0), 576),
        BuildActionMap: mapAt(0), SetActionMap: mapAt(0),
    }, given: { GetProperty: [[2, null]], SetProperty: [[1, null]],
        GetDeviceState: [[4, null]], GetDeviceData: [[16, null, null, 0]] } }),
];
/** Arguments no method reads, and why. @type {Record<string, string>} */
const UNREAD = Object.fromEntries([
    ...['IDirectInput8W.CreateDevice pUnkOuter', 'IDirectInput7W.CreateDeviceEx pUnkOuter']
        .map(one=>[one, 'a device is made for no aggregate']),
    ...['rguidClass', 'ptszName', 'pguidInstance'].map(argument=>
        [`IDirectInput8W.FindDevice ${argument}`, 'no device is found by its name']),
    ...['IDirectInput8W', 'IDirectInputDevice8W'].map(one=>
        [`${one}.Initialize hinst`, 'a module asks, and only whether one does matters']),
    ['IDirectInputDevice8W.BuildActionMap lpszUserName', 'one map serves every user'],
    ...['GetProperty', 'SetProperty'].map(one=>
        [`IDirectInputDevice8W.${one} rguidProp`, 'a property is a small number, not an address']),
]);

test('no method of DirectInput cuts an address past 4 GiB, or takes one for null', async()=>{
    assert.deepEqual((await wrongAddresses(await Promise.all(INTERFACES), UNREAD, 8,
        PAST_4_GIB)).wrong, []);
});

for (const [width, base] of /** @type {[4 | 8, number][]} */ ([[4, ABOVE_2_GIB],
    [8, PAST_4_GIB]]))
{
    test(`an action's application data comes back whole with its event, ${width * 8}-bit`,
        async()=>{
            const process = processAt(width, base);
            const guest = guestOf(process);
            const device = await keyboard(process);
            // A program keeps the address of its own handler there.
            const [handler, events, count] = [16, 64, 4].map(process.allocateFar);
            const map = actionMap(process, process.allocateFar(0x258), handler);
            assert.equal(await call(process, device, 'BuildActionMap', map, 0, 0), 0);
            assert.equal(await call(process, device, 'SetActionMap', map, 0, 0), 0);
            assert.equal(await call(process, device, 'Acquire'), 0);
            const press = async()=>{
                dinput(process).post({ kind: 'key', code: DIK_A, down: true });
                dinput(process).post({ kind: 'key', code: DIK_A, down: false });
                guest.set32(count, 2);
                assert.equal(await call(process, device, 'GetDeviceData',
                    width === 8 ? 24 : 20, events, count, 0), 0);
                assert.equal(guest.u32(count), 2);
                return guest.ptr(events + 16);
            };
            assert.equal(await press(), handler);
            // DIPROP_APPDATA, in a DIPROPPOINTER, by the action's offset.
            const pointer = process.allocateFar(24);
            guest.set32s(pointer, [16 + width, 16, 0, 1]);
            guest.setPtr(pointer + 16, events);
            assert.equal(await call(process, device, 'SetProperty', 22, pointer), 0);
            assert.equal(await press(), events);
            process.end();
        });
}

test('a 32-bit program\'s pointers above 2 GiB are its own', async()=>{
    assert.deepEqual((await wrongAddresses(await Promise.all(INTERFACES), UNREAD, 4,
        ABOVE_2_GIB)).wrong, []);
});
