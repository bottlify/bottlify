/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../../../tools/fixtures/allocation.mjs';
import { createVtables } from '../../bridge/internal/vtable.js';
import { IUNKNOWN_METHODS, IID_IUNKNOWN } from '../../win32/ole32/objects.js';
import { writeGuid, readGuid, formatGuid } from '../../../system/guid.js';

/** A test memory as the port's view a GUID is read through. @param {any} memory */
const viewOf = memory=>({ view: (/** @type {number} */ address, /** @type {number} */ length)=>
    memory.readMemory(address, length) });
import {
    createDirectInput, createPublisher, describe,
    DI_OK, DI_BUFFEROVERFLOW, DI_NOEFFECT, DIENUM_STOP,
    GUID_SysKeyboard, GUID_SysMouse,
    IID_IDirectInputA, IID_IDirectInputW, IID_IDirectInput7A, IID_IDirectInput2A,
    IID_IDirectInput2W, IID_IDirectInput7W,
    IID_IDirectInput8A, IID_IDirectInput8W, IID_IDirectInputDeviceA, IID_IDirectInputDeviceW,
    IID_IDirectInputDevice2A, IID_IDirectInputDevice7A, IID_IDirectInputDevice8A,
    IID_IDirectInputDevice8W,
    IDIRECTINPUT_SLOTS, IDIRECTINPUT7_SLOTS, IDIRECTINPUT8_SLOTS,
    IDIRECTINPUTDEVICE_SLOTS, IDIRECTINPUTDEVICE2_SLOTS, IDIRECTINPUTDEVICE7_SLOTS,
    IDIRECTINPUTDEVICE8_SLOTS, IDIRECTINPUTJOYCONFIG8_SLOTS,
    DIDEVICEOBJECTDATA, DIDEVICEINSTANCE, DIDEVICEOBJECTINSTANCE, DIPROPDWORD_DATA,
    DIPROP_BUFFERSIZE, DIDEVCAPS,
} from './seam.js';
import { KEY_DOWN, DIMOUSE_OFS } from './devices.js';
import { withPointers } from '../../memory/pointers.fixture.js';
import { argBytesOf, partsOf } from '../../../system/signature.js';

const DIERR_INVALIDPARAM = 0x80070057 | 0;
const DIERR_NOTACQUIRED = 0x8007000c | 0;
const DIERR_UNSUPPORTED = 0x80004001 | 0;
const DIERR_DEVICENOTREG = 0x80040154 | 0;
const DIERR_ACQUIRED = 0x800700aa | 0;
const DIERR_NOTBUFFERED = 0x80040207 | 0;
/** MAKEDIPROP numbers the seam does not export. */
const DIPROP_AXISMODE = 2;
const DIPROP_RANGE = 4;

const DIK_A = 0x1e;
const DIK_S = 0x1f;

/** Where the fixture puts things in its flat guest memory. */
/** The program's module handle, which every DirectInput after the first requires. */
const INSTANCE = 0x00400000;

const AT = Object.freeze({
    guid: 0x0400,
    iid: 0x0420,
    out: 0x1000,
    format: 0x2000,
    property: 0x2100,
    data: 0x3000,
    count: 0x2200,
    state: 0x4000,
    caps: 0x5000,
});

function guestMemory(){
    const bytes = new Uint8Array(0x100000);
    const view = new DataView(bytes.buffer);
    /** @param {number} address */
    const u32 = address=>view.getUint32(address, true);
    /** @param {number} address @param {number} value */
    const setU32 = (address, value)=>view.setUint32(address, value, true);
    return {
        bytes, u32, setU32, readU32: u32, writeU32: setU32,
        /** @param {number} address @param {number} length */
        readMemory: (address, length)=>bytes.subarray(address, address + length),
        /** @param {number} address @param {Uint8Array} data */
        writeMemory: (address, data)=>bytes.set(data, address),
        /** @param {number} address */
        i32: address=>view.getInt32(address, true),
    };
}

function fakeBridge(){
    /** @type {Map<number, { object: any, id: string, methods: any[] }>} */
    const byPointer = new Map();
    const published = new WeakMap();
    let next = 0x10000;
    return {
        byPointer,
        /** @param {number} pointer */
        recordAt(pointer){
            const entry = byPointer.get(pointer);
            assert.ok(entry, `nothing published at ${pointer}`);
            return entry;
        },
        /** @param {any} object @param {string} id */
        publishInterface(object, id){
            const record = object.interfaceFor(id);
            if (!record)
            {
                return 0;
            }
            let byInterface = published.get(object);
            if (!byInterface)
            {
                byInterface = new Map();
                published.set(object, byInterface);
            }
            if (byInterface.has(id))
            {
                return byInterface.get(id);
            }
            const pointer = next;
            next += 4;
            byInterface.set(id, pointer);
            byPointer.set(pointer, { object, id, methods: record.methods });
            return pointer;
        },
        /**
         * Calls a method the way the bridge does: the interface pointer the
         * guest pushed identifies the object and is *not* passed on, so `args`
         * begins at the method's first declared argument.
         *
         * @param {number} pointer @param {string} name @param {number[]} args
         */
        call(pointer, name, args = []){
            const entry = byPointer.get(pointer);
            assert.ok(entry, `nothing published at ${pointer}`);
            const method = entry.methods.find((/** @type {any} */ m)=>m.name === name);
            assert.ok(method, `${entry.id} has no ${name}`);
            assert.ok(method.invoke, `${entry.id}::${name} is not implemented`);
            return method.invoke(entry.object, args) | 0;
        },
        /**
         * A call whose answer may be a promise, for the methods that call back
         * into guest code -- an enumeration parks the caller while the guest
         * runs, so coercing the answer here would lose it.
         *
         * @param {number} pointer @param {string} name @param {number[]} args
         */
        async callAsync(pointer, name, args = []){
            const entry = byPointer.get(pointer);
            assert.ok(entry, `nothing published at ${pointer}`);
            const method = entry.methods.find((/** @type {any} */ m)=>m.name === name);
            assert.ok(method, `${entry.id} has no ${name}`);
            assert.ok(method.invoke, `${entry.id}::${name} is not implemented`);
            return method.invoke(entry.object, args);
        },
        /** @param {number} pointer */
        methodsOf: pointer=>byPointer.get(pointer)?.methods ?? [],
    };
}

function clock(){
    let ms = 5000;
    return { now: ()=>ms, advance: (/** @type {number} */ by)=>{
        ms += by;
    } };
}

/**
 * @param {{ windows?: Record<number, 'top' | 'child'> }} [options]
 *     The windows a SetCooperativeLevel may name, by handle. Without it the
 *     seam is told nothing and takes any handle as a window.
 */
/** @param {{ windows?: Record<number, 'top' | 'child'>, foreground?: () => number,
 *     mouseHeld?: (held: boolean) => void, rawInput?: { claim: (usage: number,
 *     flags: number) => number, release: (usage: number) => void },
 *     pointerSize?: 4 | 8 }} [options] */
function fixture({ windows, foreground, mouseHeld, rawInput, pointerSize } = {}){
    const memory = guestMemory();
    const bridge = fakeBridge();
    const time = clock();
    /** @type {number[]} */
    const signalled = [];
    /**
     * Every call the seam made into guest code, in order, with the structure
     * its first argument pointed at as the callback saw it -- a seam may write
     * the next one over the same memory once the callback has returned.
     *
     * @type {{ entry: number, args: number[], thread: unknown, seen: Uint8Array }[]}
     */
    const calls = [];
    /** What the next guest callback answers; DIENUM_CONTINUE unless told. */
    /** @type {number[]} */
    const answers = [];
    // A fresh token every call, so a test can tell "named once, before the
    // enumeration's first await" from "asked again for a later device" --
    // the second would be a different token in a real bridge, because by
    // then the processor may belong to somebody else.
    let threadRequests = 0;
    let arena = 0x80000;
    const dinput = createDirectInput({
        guest: withPointers(memory, pointerSize ?? 4).guest,
        now: time.now,
        publishInterface: (object, id)=>bridge.publishInterface(object, id),
        signal: event=>signalled.push(event),
        /** @param {number} bytes */
        allocate: bytes=>{
            const address = arena;
            arena += (bytes + 15) & ~15;
            return address;
        },
        callGuest: (entry, args, thread)=>{
            calls.push({ entry, args, thread,
                seen: memory.bytes.slice(args[0], args[0] + DIDEVICEINSTANCE.SIZE_W) });
            return Promise.resolve(answers.shift() ?? 1);
        },
        callerThread: ()=>`thread-token-${++threadRequests}`,
        windowKind: windows && (hwnd=>windows[hwnd] ?? null),
        foreground,
        mouseHeld,
        rawInput,
        ...pointerSize ? { pointerSize } : {},
    });
    const root = (()=>{
        const result = dinput.libraries['DINPUT.dll']
            .DirectInputCreateA.handler([INSTANCE, 0x0700, AT.out, 0]);
        assert.equal(result, DI_OK);
        return memory.u32(AT.out);
    })();
    return { memory, bridge, time, dinput, signalled, root, calls, answers };
}

/**
 * CreateDevice for one of the two system devices.
 *
 * @param {any} f @param {string} guid
 */
function createDevice(f, guid){
    writeGuid(f.memory, AT.guid, guid);
    const result = f.bridge.call(f.root, 'CreateDevice', [AT.guid, AT.out, 0]);
    assert.equal(result, DI_OK, 'CreateDevice');
    return f.memory.u32(AT.out);
}

const DIDFT_OPTIONAL = 0x80000000;
const ANY_AXIS = 0x00ffff03;
const ANY_BUTTON = 0x00ffff0c;

/**
 * A DIDATAFORMAT and its objects, as dinput.lib's c_dfDIKeyboard (256
 * bytes), c_dfDIMouse (16) and c_dfDIMouse2 (20) lay them out; any other
 * size is `objects`, or none.
 *
 * @param {any} memory @param {number} dataSize
 * @param {{ guid: string | null, offset: number, type: number }[]} [objects]
 */
function dataFormat(memory, dataSize, objects){
    const list = objects ?? (dataSize === 256
        ? Array.from({ length: 256 }, (_, key)=>({
            guid: GUID_Key, offset: key, type: (DIDFT_OPTIONAL | 0x0c | key << 8) >>> 0,
        }))
        : dataSize === 16 || dataSize === 20
            ? [
                { guid: GUID_XAxis, offset: 0, type: ANY_AXIS },
                { guid: GUID_YAxis, offset: 4, type: ANY_AXIS },
                { guid: GUID_ZAxis, offset: 8, type: (DIDFT_OPTIONAL | ANY_AXIS) >>> 0 },
                ...Array.from({ length: dataSize - 12 }, (_, button)=>({
                    guid: null, offset: 12 + button, type: (DIDFT_OPTIONAL | ANY_BUTTON) >>> 0,
                })),
            ]
            : []);
    const guids = [...new Set(list.map(one=>one.guid).filter(guid=>guid !== null))];
    const guidAt = (/** @type {string} */ guid)=>0xd0000 + guids.indexOf(guid) * 16;
    for (const guid of guids)
    {
        writeGuid(memory, guidAt(guid), guid);
    }
    const array = 0xc0000;
    list.forEach((one, index)=>{
        const at = array + index * 16;
        memory.setU32(at, one.guid === null ? 0 : guidAt(one.guid));
        memory.setU32(at + 4, one.offset);
        memory.setU32(at + 8, one.type);
        memory.setU32(at + 12, 0);
    });
    memory.setU32(AT.format + 0x00, 0x18); // dwSize
    memory.setU32(AT.format + 0x04, 0x10); // dwObjSize
    memory.setU32(AT.format + 0x08, 0x02); // DIDF_RELAXIS
    memory.setU32(AT.format + 0x0c, dataSize);
    memory.setU32(AT.format + 0x10, list.length);
    memory.setU32(AT.format + 0x14, array);
    return AT.format;
}

/** @param {any} memory @param {number} address @param {number} max */
function readAnsi(memory, address, max){
    let text = '';
    for (let index = 0; index < max; index++)
    {
        const code = memory.bytes[address + index];
        if (code === 0)
        {
            break;
        }
        text += String.fromCharCode(code);
    }
    return text;
}

/** @param {any} memory @param {number} address @param {number} max */
function readWide(memory, address, max){
    let text = '';
    for (let index = 0; index < max; index++)
    {
        const code = memory.bytes[address + index * 2]
            | memory.bytes[address + index * 2 + 1] << 8;
        if (code === 0)
        {
            break;
        }
        text += String.fromCharCode(code);
    }
    return text;
}

/** A keyboard, created, formatted and acquired. */
function keyboard(f = fixture()){
    const device = createDevice(f, GUID_SysKeyboard);
    assert.equal(f.bridge.call(device, 'SetDataFormat', [dataFormat(f.memory, 256)]), DI_OK);
    assert.equal(f.bridge.call(device, 'Acquire', []), DI_OK);
    return { ...f, device };
}

/** A mouse, created, formatted with DIMOUSESTATE and acquired. */
function mouse(f = fixture(), size = 16){
    const device = createDevice(f, GUID_SysMouse);
    assert.equal(f.bridge.call(device, 'SetDataFormat', [dataFormat(f.memory, size)]), DI_OK);
    assert.equal(f.bridge.call(device, 'Acquire', []), DI_OK);
    return { ...f, device };
}

/**
 * A DIPROPHEADER at AT.property for the whole device, in a structure of
 * `size` bytes: DIPROPDWORD is 20, DIPROPRANGE 24.
 *
 * @param {any} memory @param {number} size
 */
function propertyHeader(memory, size){
    memory.setU32(AT.property, size);
    memory.setU32(AT.property + 4, 16);
    memory.setU32(AT.property + 8, 0);
    memory.setU32(AT.property + 12, 0);
}

/**
 * DIPROP_BUFFERSIZE, set the one way it can be: with the device let go of
 * and taken back afterwards.
 *
 * @param {any} f @param {number} device @param {number} size
 */
function setBufferSize(f, device, size){
    f.bridge.call(device, 'Unacquire', []);
    propertyHeader(f.memory, 20);
    f.memory.setU32(AT.property + DIPROPDWORD_DATA, size);
    assert.equal(
        f.bridge.call(device, 'SetProperty', [DIPROP_BUFFERSIZE, AT.property]), DI_OK);
    assert.equal(f.bridge.call(device, 'Acquire', []), DI_OK);
}

test('every slot pops what dinput.h declares, `this` counted', ()=>{
    // The arguments of each method in vtable order, counted in the header.
    for (const [slots, counts] of /** @type {[readonly string[], number[]][]} */ ([
        [IDIRECTINPUT8_SLOTS, [3, 4, 1, 2, 2, 3, 5, 4]],
        [IDIRECTINPUT7_SLOTS, [3, 4, 1, 2, 2, 3, 4]],
        [IDIRECTINPUTDEVICE8_SLOTS, [1, 3, 2, 2, 0, 0, 2, 4, 1, 1, 2, 3, 1, 2, 3,
            4, 3, 2, 1, 1, 3, 1, 0, 4, 4, 4, 3, 3, 1]],
        [IDIRECTINPUTJOYCONFIG8_SLOTS, [0, 0, 2, 0, 2, 3, 4, 1, 3, 3, 1, 2, 2, 2, 3, 1]],
    ]))
    {
        const { methods } = describe('{00000000-0000-0000-0000-000000000000}', slots);
        assert.deepEqual(methods.map(method=>argBytesOf(method, { method: true })),
            counts.map(count=>4 + count * 4));
    }
});

test('IDirectInput8 is not IDirectInput7 with a different name', ()=>{
    // Deriving one from the other puts ConfigureDevices where CreateDeviceEx
    // belongs, and every call after slot 8 lands in the wrong function.
    assert.equal(partsOf(IDIRECTINPUT7_SLOTS[6]).name, 'CreateDeviceEx');
    assert.equal(partsOf(IDIRECTINPUT8_SLOTS[6]).name, 'EnumDevicesBySemantics');
    assert.deepEqual(IDIRECTINPUT8_SLOTS.slice(0, 5), IDIRECTINPUT_SLOTS.slice(0, 5));
});

test('each device generation keeps the previous one\'s slots in place', ()=>{
    const base = IDIRECTINPUTDEVICE_SLOTS.map(sig=>partsOf(sig).name);
    const two = IDIRECTINPUTDEVICE2_SLOTS.map(sig=>partsOf(sig).name);
    const eight = IDIRECTINPUTDEVICE8_SLOTS.map(sig=>partsOf(sig).name);
    assert.deepEqual(two.slice(0, base.length), base);
    assert.deepEqual(eight.slice(0, two.length), two);
    assert.equal(two[base.length], 'CreateEffect');
    assert.equal(eight.at(-1), 'GetImageInfo');
});

test('a published vtable begins with IUnknown\'s three, in order', ()=>{
    const f = fixture();
    const methods = f.bridge.methodsOf(f.root);
    assert.deepEqual(methods.slice(0, 3).map((/** @type {any} */ m)=>m.name),
        IUNKNOWN_METHODS.map(m=>m.name));
    assert.equal(methods[3].name, 'CreateDevice');
});

test('every device slot is present, including the ones nothing implements', ()=>{
    const f = keyboard();
    const names = f.bridge.methodsOf(f.device).slice(3).map((/** @type {any} */ m)=>m.name);
    assert.deepEqual(names, IDIRECTINPUTDEVICE_SLOTS.map(sig=>partsOf(sig).name));
    const controlPanel = f.bridge.methodsOf(f.device).find(
        (/** @type {any} */ m)=>m.name === 'RunControlPanel');
    assert.ok(controlPanel, 'a missing slot shifts Initialize and everything after it');
    assert.equal(controlPanel.invoke, undefined);
});

test('each CreateDevice makes an object of its own, and each hears the device', ()=>{
    // Wine's dinput.c test_CreateDevice: the device CreateDevice answered is
    // released to nothing by one Release, whatever was made before it.
    const f = keyboard();
    const second = createDevice(f, GUID_SysKeyboard);
    assert.notEqual(second, f.device, 'a second object');
    assert.equal(f.bridge.call(second, 'SetDataFormat', [dataFormat(f.memory, 256)]), DI_OK);
    assert.equal(f.bridge.call(second, 'Acquire', []), DI_OK);
    f.dinput.post({ kind: 'key', code: DIK_A, down: true });
    for (const device of [f.device, second])
    {
        f.memory.bytes.fill(0, AT.state, AT.state + 256);
        assert.equal(f.bridge.call(device, 'GetDeviceState', [256, AT.state]), DI_OK);
        assert.equal(f.memory.bytes[AT.state + DIK_A], KEY_DOWN, 'each hears the key');
    }
    assert.equal(f.bridge.recordAt(second).object.release(), 0, 'one reference, its own');
    assert.equal(f.bridge.recordAt(f.device).object.release(), 0);
    assert.notEqual(createDevice(f, GUID_SysMouse), createDevice(f, GUID_SysKeyboard));
});

test('CreateDevice refuses a GUID that names no device it has', ()=>{
    const f = fixture();
    writeGuid(f.memory, AT.guid, '{11111111-2222-3333-4444-555555555555}');
    f.memory.setU32(AT.out, 0xdeadbeef);
    assert.equal(f.bridge.call(f.root, 'CreateDevice', [AT.guid, AT.out, 0]),
        DIERR_DEVICENOTREG);
    assert.equal(f.memory.u32(AT.out), 0, 'and zeroes the pointer it refused to fill');
});

test('CreateDevice hands back the device interface its root is declared with', ()=>{
    // dinput.h: IDirectInput8A::CreateDevice fills an LPDIRECTINPUTDEVICE8A,
    // each earlier root an LPDIRECTINPUTDEVICEA, and a W root the W of either.
    const f = fixture();
    const adapter = f.bridge.recordAt(f.root).object;
    const rootW = f.bridge.publishInterface(adapter, IID_IDirectInputW);
    const root7 = f.bridge.publishInterface(adapter, IID_IDirectInput7A);
    const cases = [
        [f.root, IID_IDirectInputDeviceA, IDIRECTINPUTDEVICE_SLOTS],
        [rootW, IID_IDirectInputDeviceW, IDIRECTINPUTDEVICE_SLOTS],
        [root7, IID_IDirectInputDeviceA, IDIRECTINPUTDEVICE_SLOTS],
        [directInput8(f, false), IID_IDirectInputDevice8A, IDIRECTINPUTDEVICE8_SLOTS],
        [directInput8(f, true), IID_IDirectInputDevice8W, IDIRECTINPUTDEVICE8_SLOTS],
    ];
    for (const [root, id, slots] of /** @type {[number, string, any[]][]} */ (cases))
    {
        writeGuid(f.memory, AT.guid, GUID_SysMouse);
        assert.equal(f.bridge.call(root, 'CreateDevice', [AT.guid, AT.out, 0]), DI_OK);
        const pointer = f.memory.u32(AT.out);
        assert.equal(f.bridge.recordAt(pointer).id, id);
        assert.equal(f.bridge.methodsOf(pointer).length, 3 + slots.length, id);
    }
});

test('CreateDeviceEx hands back the interface the caller named', ()=>{
    const f = fixture();
    writeGuid(f.memory, AT.guid, GUID_SysKeyboard);
    writeGuid(f.memory, AT.iid, IID_IDirectInputDevice7A);
    // CreateDeviceEx arrived with IDirectInput7, so the call has to be made
    // through that interface rather than the one DirectInputCreateA hands out.
    const adapter = f.bridge.recordAt(f.root).object;
    const root7 = f.bridge.publishInterface(adapter, IID_IDirectInput7A);
    assert.equal(f.bridge.call(root7, 'CreateDeviceEx', [AT.guid, AT.iid, AT.out, 0]),
        DI_OK);
    const pointer = f.memory.u32(AT.out);
    // Handing back an IDirectInputDevice here would give a program expecting
    // device7 a vtable fifteen slots long where it calls the twentieth.
    assert.equal(f.bridge.recordAt(pointer).id, IID_IDirectInputDevice7A);
    assert.equal(f.bridge.methodsOf(pointer).length,
        3 + IDIRECTINPUTDEVICE7_SLOTS.length);
    // IDirectInputDevice8 is not a generation a root before 8 makes.
    writeGuid(f.memory, AT.iid, IID_IDirectInputDevice8A);
    assert.equal(f.bridge.call(root7, 'CreateDeviceEx', [AT.guid, AT.iid, AT.out, 0]),
        0x80004002 | 0);
});

test('CreateDeviceEx refuses an interface the device does not have', ()=>{
    const f = fixture();
    writeGuid(f.memory, AT.guid, GUID_SysKeyboard);
    writeGuid(f.memory, AT.iid, '{11111111-2222-3333-4444-555555555555}');
    const adapter = f.bridge.recordAt(f.root).object;
    const root7 = f.bridge.publishInterface(adapter, IID_IDirectInput7A);
    assert.equal(f.bridge.call(root7, 'CreateDeviceEx', [AT.guid, AT.iid, AT.out, 0]),
        0x80004002 | 0);
    assert.equal(f.memory.u32(AT.out), 0);
});

test('a device answers to the generations of the root that made it, and to IUnknown', ()=>{
    // Wine's device8.c: a device of a root before 8 is not an
    // IDirectInputDevice8, and one of IDirectInput8 is nothing older.
    const f = keyboard();
    const adapter = f.bridge.recordAt(f.device).object;
    for (const iid of [IID_IDirectInputDeviceA, IID_IDirectInputDevice2A,
        IID_IDirectInputDevice7A, IID_IUNKNOWN])
    {
        assert.ok(adapter.interfaceFor(iid), iid);
    }
    assert.equal(adapter.interfaceFor(IID_IDirectInputDevice8A), null);
    assert.equal(adapter.interfaceFor('{11111111-2222-3333-4444-555555555555}'), null);
    const eight = f.bridge.recordAt(device8(f, GUID_SysMouse, false)).object;
    assert.ok(eight.interfaceFor(IID_IDirectInputDevice8A));
    assert.ok(eight.interfaceFor('{54D41081-DC15-4833-A41B-748F73A38179}'), 'Device8W');
    assert.equal(eight.interfaceFor(IID_IDirectInputDeviceA), null);
    assert.equal(eight.interfaceFor('{57D7C6BD-2356-11D3-8E9D-00C04F6844AE}'), null, 'Device7W');
});

test('an unacquired device reports so rather than handing back zeroes', ()=>{
    const f = fixture();
    const device = createDevice(f, GUID_SysKeyboard);
    f.bridge.call(device, 'SetDataFormat', [dataFormat(f.memory, 256)]);
    assert.equal(f.bridge.call(device, 'GetDeviceState', [256, AT.state]),
        DIERR_NOTACQUIRED, 'zeroes read as the player letting go of everything');
    // The buffer is another matter before DirectInput 8 -- see the test of it
    // outliving Unacquire -- so the read is refused of a device made by 8.
    const device8th = device8(f, GUID_SysKeyboard, false);
    assert.equal(f.bridge.call(device8th, 'GetDeviceData',
        [DIDEVICEOBJECTDATA.SIZE, AT.data, AT.count, 0]), DIERR_NOTACQUIRED);
});

test('SetDataFormat reads the layout the program describes, object by object', ()=>{
    const f = fixture();
    const device = createDevice(f, GUID_SysMouse);
    assert.equal(f.bridge.call(device, 'SetDataFormat', [dataFormat(f.memory, 16)]), DI_OK);
    assert.equal(f.bridge.call(device, 'SetDataFormat', [dataFormat(f.memory, 20)]), DI_OK);
    // A program's own structure: the Y axis first, then X, then the first
    // button, in twelve bytes of its choosing.
    assert.equal(f.bridge.call(device, 'SetDataFormat', [dataFormat(f.memory, 12, [
        { guid: GUID_YAxis, offset: 0, type: ANY_AXIS },
        { guid: GUID_XAxis, offset: 4, type: ANY_AXIS },
        { guid: null, offset: 8, type: ANY_BUTTON },
    ])]), DI_OK);
    assert.equal(f.bridge.call(device, 'Acquire', []), DI_OK);
    f.dinput.post({ kind: 'mouseMove', x: 3, y: -2 });
    f.dinput.post({ kind: 'mouseButton', code: 0, down: true });
    assert.equal(f.bridge.call(device, 'GetDeviceState', [12, AT.state]), DI_OK);
    const view = new DataView(f.memory.bytes.buffer);
    assert.equal(view.getInt32(AT.state, true), -2, 'Y where the program put it');
    assert.equal(view.getInt32(AT.state + 4, true), 3);
    assert.equal(f.memory.bytes[AT.state + 8], 0x80);
    assert.equal(f.bridge.call(device, 'SetDataFormat', [0]), DIERR_INVALIDPARAM);
});

test('a format asking for an object the device lacks is refused unless it is optional', ()=>{
    const f = fixture();
    const device = createDevice(f, GUID_SysKeyboard);
    assert.equal(f.bridge.call(device, 'SetDataFormat', [dataFormat(f.memory, 16)]),
        DIERR_INVALIDPARAM, 'a keyboard has no X axis');
    assert.equal(f.bridge.call(device, 'SetDataFormat', [dataFormat(f.memory, 4, [
        { guid: GUID_XAxis, offset: 0, type: (DIDFT_OPTIONAL | ANY_AXIS) >>> 0 },
    ])]), DI_OK);
    assert.equal(f.bridge.call(device, 'SetDataFormat', [dataFormat(f.memory, 4, [
        { guid: GUID_Key, offset: 4, type: ANY_BUTTON },
    ])]), DIERR_INVALIDPARAM, 'an object past the structure');
});

test('GetDeviceState writes the whole keyboard array', ()=>{
    const f = keyboard();
    f.dinput.post({ kind: 'key', code: DIK_A, down: true });
    assert.equal(f.bridge.call(f.device, 'GetDeviceState', [256, AT.state]), DI_OK);
    assert.equal(f.memory.bytes[AT.state + DIK_A], KEY_DOWN);
    assert.equal(f.memory.bytes[AT.state + DIK_S], 0);
});

test('GetDeviceState refuses a size that disagrees with the format that was set', ()=>{
    const f = keyboard();
    assert.equal(f.bridge.call(f.device, 'GetDeviceState', [16, AT.state]),
        DIERR_INVALIDPARAM, 'filling 256 bytes would hide the bug behind a smashed stack');
    assert.equal(f.bridge.call(f.device, 'GetDeviceState', [256, 0]), DIERR_INVALIDPARAM);
});

test('a size that disagrees with the mouse format that was set is refused', ()=>{
    const f = mouse(fixture(), 16);
    // Both are layouts this device could have had, so only the format the
    // program actually set says which -- and writing twenty bytes into the
    // sixteen it allocated is four bytes of somebody else's stack.
    assert.equal(f.bridge.call(f.device, 'GetDeviceState', [20, AT.state]),
        DIERR_INVALIDPARAM);
    assert.equal(f.bridge.call(f.device, 'GetDeviceState', [16, AT.state]), DI_OK);
});

test('GetDeviceState writes DIMOUSESTATE as three longs and four buttons', ()=>{
    const f = mouse();
    f.dinput.post({ kind: 'mouseMove', x: 7, y: -4 });
    f.dinput.post({ kind: 'mouseWheel', wheel: 120 });
    f.dinput.post({ kind: 'mouseButton', code: 1, down: true });
    assert.equal(f.bridge.call(f.device, 'GetDeviceState', [16, AT.state]), DI_OK);
    assert.equal(f.memory.i32(AT.state + DIMOUSE_OFS.X), 7);
    assert.equal(f.memory.i32(AT.state + DIMOUSE_OFS.Y), -4, 'a signed delta, not a position');
    assert.equal(f.memory.i32(AT.state + DIMOUSE_OFS.Z), 120);
    assert.equal(f.memory.bytes[AT.state + DIMOUSE_OFS.BUTTON0 + 1], KEY_DOWN);
});

test('DIMOUSESTATE2 carries the fifth button DIMOUSESTATE has no room for', ()=>{
    const f = mouse(fixture(), 20);
    f.dinput.post({ kind: 'mouseButton', code: 4, down: true });
    assert.equal(f.bridge.call(f.device, 'GetDeviceState', [20, AT.state]), DI_OK);
    assert.equal(f.memory.bytes[AT.state + DIMOUSE_OFS.BUTTON0 + 4], KEY_DOWN);
    // Twenty bytes, not one more: the byte after is the caller's.
    assert.equal(f.memory.bytes[AT.state + 20], 0);
});

test('reading the mouse clears its axes', ()=>{
    const f = mouse();
    f.dinput.post({ kind: 'mouseMove', x: 7, y: 0 });
    f.bridge.call(f.device, 'GetDeviceState', [16, AT.state]);
    f.bridge.call(f.device, 'GetDeviceState', [16, AT.state]);
    assert.equal(f.memory.i32(AT.state + DIMOUSE_OFS.X), 0);
});

test('SetProperty and GetProperty round-trip the buffer size', ()=>{
    const f = keyboard();
    setBufferSize(f, f.device, 64);
    f.memory.setU32(AT.property + DIPROPDWORD_DATA, 0);
    assert.equal(
        f.bridge.call(f.device, 'GetProperty', [DIPROP_BUFFERSIZE, AT.property]), DI_OK);
    assert.equal(f.memory.u32(AT.property + DIPROPDWORD_DATA), 64);
});

test('an unknown property is accepted on set and refused on get', ()=>{
    const f = keyboard();
    // Ranges and dead zones: the device is already relative and unscaled.
    // joystick8.c takes DIPROP_RANGE on an acquired device.
    propertyHeader(f.memory, 24);
    assert.equal(f.bridge.call(f.device, 'SetProperty', [DIPROP_RANGE, AT.property]), DI_OK);
    assert.equal(f.bridge.call(f.device, 'GetProperty', [DIPROP_RANGE, AT.property]),
        DIERR_UNSUPPORTED, 'the keyboard as a whole has no range');
    assert.equal(f.bridge.call(f.device, 'SetProperty', [DIPROP_BUFFERSIZE, 0]),
        DIERR_INVALIDPARAM);
});

test('the axis mode is settled before the device is acquired', ()=>{
    // joystick8.c: SetProperty(DIPROP_AXISMODE) on a held device is
    // DIERR_ACQUIRED, as the buffer size is.
    const f = mouse();
    f.memory.setU32(AT.property + DIPROPDWORD_DATA, 1); // DIPROPAXISMODE_REL
    assert.equal(f.bridge.call(f.device, 'SetProperty', [DIPROP_AXISMODE, AT.property]),
        DIERR_ACQUIRED);
    assert.equal(f.bridge.call(f.device, 'Unacquire', []), DI_OK);
    assert.equal(f.bridge.call(f.device, 'SetProperty', [DIPROP_AXISMODE, AT.property]),
        DI_OK);
});

test('a device\'s axis mode is its data format\'s, and absolute before it has one', ()=>{
    // Wine's device8.c test_sys_mouse and test_sys_keyboard: DIPROP_AXISMODE
    // on the whole device answers absolute until SetDataFormat, then the
    // format's own (c_dfDIMouse2 and c_dfDIKeyboard are DIDF_RELAXIS).
    const f = fixture();
    for (const guid of [GUID_SysMouse, GUID_SysKeyboard])
    {
        const device = createDevice(f, guid);
        propertyHeader(f.memory, 20);
        f.memory.setU32(AT.property + DIPROPDWORD_DATA, 7);
        assert.equal(f.bridge.call(device, 'GetProperty', [DIPROP_AXISMODE, AT.property]), DI_OK);
        assert.equal(f.memory.u32(AT.property + DIPROPDWORD_DATA), 0, `${guid}: absolute`);
        assert.equal(f.bridge.call(device, 'SetDataFormat',
            [dataFormat(f.memory, guid === GUID_SysMouse ? 16 : 256)]), DI_OK);
        assert.equal(f.bridge.call(device, 'GetProperty', [DIPROP_AXISMODE, AT.property]), DI_OK);
        assert.equal(f.memory.u32(AT.property + DIPROPDWORD_DATA), 1, `${guid}: the format's`);
    }
});

test('a mouse set to absolute axes reports where it is, and says so', ()=>{
    // SetProperty(DIPROP_AXISMODE, DIPROPAXISMODE_ABS) on the whole device:
    // the state's axes are the position, which reading does not clear.
    const f = mouse();
    assert.equal(f.bridge.call(f.device, 'Unacquire', []), DI_OK);
    propertyHeader(f.memory, 20);
    f.memory.setU32(AT.property + DIPROPDWORD_DATA, 0); // DIPROPAXISMODE_ABS
    assert.equal(f.bridge.call(f.device, 'SetProperty', [DIPROP_AXISMODE, AT.property]), DI_OK);
    f.memory.setU32(AT.property + DIPROPDWORD_DATA, 7);
    assert.equal(f.bridge.call(f.device, 'GetProperty', [DIPROP_AXISMODE, AT.property]), DI_OK);
    assert.equal(f.memory.u32(AT.property + DIPROPDWORD_DATA), 0, 'absolute, as asked');
    assert.equal(f.bridge.call(f.device, 'Acquire', []), DI_OK);
    f.dinput.post({ kind: 'mouseMove', x: 3, y: -2 });
    f.dinput.post({ kind: 'mouseMove', x: 4, y: 0 });
    const view = new DataView(f.memory.bytes.buffer);
    for (const read of ['first', 'second'])
    {
        assert.equal(f.bridge.call(f.device, 'GetDeviceState', [16, AT.state]), DI_OK);
        assert.equal(view.getInt32(AT.state, true), 7, `X at the ${read} read`);
        assert.equal(view.getInt32(AT.state + 4, true), -2);
    }
});

test('GetDeviceData writes DIDEVICEOBJECTDATA and reports how many it wrote', ()=>{
    const f = keyboard();
    setBufferSize(f, f.device, 32);
    f.dinput.post({ kind: 'key', code: DIK_A, down: true });
    f.time.advance(20);
    f.dinput.post({ kind: 'key', code: DIK_S, down: true });

    f.memory.setU32(AT.count, 10);
    assert.equal(f.bridge.call(f.device, 'GetDeviceData',
        [DIDEVICEOBJECTDATA.SIZE, AT.data, AT.count, 0]), DI_OK);
    assert.equal(f.memory.u32(AT.count), 2);

    assert.equal(f.memory.u32(AT.data + DIDEVICEOBJECTDATA.dwOfs), DIK_A);
    assert.equal(f.memory.u32(AT.data + DIDEVICEOBJECTDATA.dwData), KEY_DOWN);
    assert.equal(f.memory.u32(AT.data + DIDEVICEOBJECTDATA.dwSequence), 0);
    const second = AT.data + DIDEVICEOBJECTDATA.SIZE;
    assert.equal(f.memory.u32(second + DIDEVICEOBJECTDATA.dwOfs), DIK_S);
    assert.ok(f.memory.u32(second + DIDEVICEOBJECTDATA.dwTimeStamp)
        > f.memory.u32(AT.data + DIDEVICEOBJECTDATA.dwTimeStamp));
});

test('the DirectX 8 entry is twenty bytes and is laid out at that stride', ()=>{
    const f = keyboard();
    setBufferSize(f, f.device, 32);
    f.dinput.post({ kind: 'key', code: DIK_A, down: true });
    f.dinput.post({ kind: 'key', code: DIK_S, down: true });
    f.memory.setU32(AT.count, 10);
    assert.equal(f.bridge.call(f.device, 'GetDeviceData',
        [DIDEVICEOBJECTDATA.SIZE_DX8, AT.data, AT.count, 0]), DI_OK);
    assert.equal(
        f.memory.u32(AT.data + DIDEVICEOBJECTDATA.SIZE_DX8 + DIDEVICEOBJECTDATA.dwOfs),
        DIK_S, 'at the sixteen-byte stride this would read the first entry\'s tail');
});

test('DIPROP_APPDATA names an object\'s uAppData, -1 without one, until the next format', ()=>{
    // Wine's device8.c test_appdata_property: an object by offset or by id,
    // never the whole device or a usage; SetDataFormat starts afresh.
    const DIPROP_APPDATA = 22;
    const [DIPH_DEVICE, DIPH_BYOFFSET, DIPH_BYID, DIPH_BYUSAGE] = [0, 1, 2, 3];
    const f = keyboard();
    setBufferSize(f, f.device, 32);
    /** @param {number} how @param {number} which @param {number} value */
    const setAppData = (how, which, value)=>{
        propertyHeader(f.memory, 20);
        f.memory.setU32(AT.property + 8, which);
        f.memory.setU32(AT.property + 12, how);
        f.memory.setU32(AT.property + DIPROPDWORD_DATA, value);
        return f.bridge.call(f.device, 'SetProperty', [DIPROP_APPDATA, AT.property]);
    };
    /** @param {number} key */
    const appDataOf = key=>{
        f.dinput.post({ kind: 'key', code: key, down: true });
        f.dinput.post({ kind: 'key', code: key, down: false });
        f.memory.setU32(AT.count, 1);
        assert.equal(f.bridge.call(f.device, 'GetDeviceData',
            [DIDEVICEOBJECTDATA.SIZE_DX8, AT.data, AT.count, 0]), DI_OK);
        const value = f.memory.u32(AT.data + DIDEVICEOBJECTDATA.uAppData);
        f.memory.setU32(AT.count, 10);
        f.bridge.call(f.device, 'GetDeviceData', [DIDEVICEOBJECTDATA.SIZE_DX8, 0, AT.count, 0]);
        return value;
    };
    assert.equal(appDataOf(DIK_A), 0xffffffff, 'none set');
    assert.equal(setAppData(DIPH_DEVICE, 0, 1), DIERR_INVALIDPARAM);
    assert.equal(setAppData(DIPH_BYUSAGE, 2, 2), 0x80004001 | 0, 'DIERR_UNSUPPORTED');
    assert.equal(setAppData(DIPH_BYID, (DIK_S << 8 | 0x0c) >>> 0, 3), DI_OK);
    assert.equal(setAppData(DIPH_BYOFFSET, DIK_A, 4), DI_OK);
    assert.equal(appDataOf(DIK_A), 4);
    assert.equal(appDataOf(DIK_S), 3);
    assert.equal(f.bridge.call(f.device, 'Unacquire', []), DI_OK);
    assert.equal(f.bridge.call(f.device, 'SetDataFormat', [dataFormat(f.memory, 256)]), DI_OK);
    assert.equal(f.bridge.call(f.device, 'Acquire', []), DI_OK);
    assert.equal(appDataOf(DIK_A), 0xffffffff, 'a new format, none again');
});

test('GetDeviceData refuses an entry size that is neither of the two', ()=>{
    const f = keyboard();
    setBufferSize(f, f.device, 32);
    f.memory.setU32(AT.count, 10);
    assert.equal(f.bridge.call(f.device, 'GetDeviceData', [12, AT.data, AT.count, 0]),
        DIERR_INVALIDPARAM);
    assert.equal(f.bridge.call(f.device, 'GetDeviceData',
        [DIDEVICEOBJECTDATA.SIZE, AT.data, 0, 0]), DIERR_INVALIDPARAM);
});

test('GetDeviceData on a device with no buffer says it has none', ()=>{
    // joystick8.c: DIERR_NOTBUFFERED until DIPROP_BUFFERSIZE is set, with a
    // well-formed call on a held device -- not an empty read, which a program
    // would take as a device where nothing happened.
    const f = keyboard();
    f.dinput.post({ kind: 'key', code: DIK_A, down: true });
    f.memory.setU32(AT.count, 1);
    assert.equal(f.bridge.call(f.device, 'GetDeviceData',
        [DIDEVICEOBJECTDATA.SIZE, AT.data, AT.count, 1]), DIERR_NOTBUFFERED);
    assert.equal(f.bridge.call(f.device, 'GetDeviceData',
        [DIDEVICEOBJECTDATA.SIZE, 0, AT.count, 0]), DIERR_NOTBUFFERED);
    setBufferSize(f, f.device, 8);
    assert.equal(f.bridge.call(f.device, 'GetDeviceData',
        [DIDEVICEOBJECTDATA.SIZE, AT.data, AT.count, 0]), DI_OK);
});

test('a key injected by virtual key alone is DirectInput 8\'s by its scan code', ()=>{
    // Wine's device8.c test_sys_keyboard: keybd_event('Q', 0, 0, 0) is no key to
    // DirectInput 8, and Q to an older version, which takes the virtual key.
    const legacy = keyboard();
    const f = fixture();
    const eight = device8(f, GUID_SysKeyboard, false);
    assert.equal(f.bridge.call(eight, 'SetDataFormat', [dataFormat(f.memory, 256)]), DI_OK);
    assert.equal(f.bridge.call(eight, 'Acquire', []), DI_OK);
    const DIK_Q = 0x10;
    for (const target of [legacy, f])
    {
        target.dinput.post({ kind: 'key', code: DIK_Q, down: true, scanned: 0 });
    }
    assert.equal(legacy.bridge.call(legacy.device, 'GetDeviceState', [256, AT.state]), DI_OK);
    assert.equal(legacy.memory.bytes[AT.state + DIK_Q], 0x80);
    assert.equal(f.bridge.call(eight, 'GetDeviceState', [256, AT.state]), DI_OK);
    assert.equal(f.memory.bytes[AT.state + DIK_Q], 0, 'no scan code, no key');
    assert.equal(f.memory.bytes[AT.state], 0);
});

test('an optional POV the keyboard cannot answer reads as one at rest, over what it overlaps', ()=>{
    // Wine's device8.c test_overlapped_format.
    const f = fixture();
    const device = createDevice(f, GUID_SysKeyboard);
    const GUID_POV = '{A36D02F2-C9F3-11CF-BFC7-444553540000}';
    const format = dataFormat(f.memory, 8, [
        { guid: GUID_Key, offset: 0, type: (DIDFT_OPTIONAL | 0x0c | DIK_A << 8) >>> 0 },
        { guid: GUID_Key, offset: 1, type: (DIDFT_OPTIONAL | 0x0c | DIK_S << 8) >>> 0 },
        { guid: GUID_POV, offset: 0, type: (DIDFT_OPTIONAL | 0x10 | 0xffff << 8) >>> 0 },
    ]);
    assert.equal(f.bridge.call(device, 'SetDataFormat', [format]), DI_OK);
    assert.equal(f.bridge.call(device, 'Acquire', []), DI_OK);
    f.dinput.post({ kind: 'key', code: DIK_A, down: true });
    assert.equal(f.bridge.call(device, 'GetDeviceState', [8, AT.state]), DI_OK);
    assert.equal(f.memory.u32(AT.state), 0xffffffff);
    assert.equal(f.memory.u32(AT.state + 4), 0);
});

test('GetDeviceData with a null array takes the events out, which is how a buffer is flushed', ()=>{
    // DirectInput's documentation and Wine's device8.c test_overlapped_format.
    const f = keyboard();
    setBufferSize(f, f.device, 32);
    f.dinput.post({ kind: 'key', code: DIK_A, down: true });

    f.memory.setU32(AT.count, 0xffffffff);
    assert.equal(f.bridge.call(f.device, 'GetDeviceData',
        [DIDEVICEOBJECTDATA.SIZE, 0, AT.count, 0]), DI_OK);
    assert.equal(f.memory.u32(AT.count), 1);

    f.memory.setU32(AT.count, 10);
    f.bridge.call(f.device, 'GetDeviceData', [DIDEVICEOBJECTDATA.SIZE, AT.data, AT.count, 0]);
    assert.equal(f.memory.u32(AT.count), 0, 'nothing is left to read');
});

test('looking at a buffered key reads the argument words in place', async()=>{
    const f = keyboard();
    setBufferSize(f, f.device, 32);
    f.dinput.post({ kind: 'key', code: DIK_A, down: true });
    f.memory.setU32(AT.count, 1);
    const args = [DIDEVICEOBJECTDATA.SIZE, AT.data, AT.count, 1];
    const { object, methods } = f.bridge.recordAt(f.device);
    const read = methods.find((/** @type {any} */ m)=>m.name === 'GetDeviceData').invoke;
    const made = await bytesPerCall(()=>{ read(object, args); });
    Object.defineProperty(args, Symbol.iterator, { get: ()=>assert.fail('iterated the call') });
    assert.equal(read(object, args), DI_OK);
    assert.equal(f.memory.u32(AT.count), 1);
    assert.equal(f.memory.u32(AT.data + DIDEVICEOBJECTDATA.dwOfs), DIK_A);
    assert.ok(made < 4, `${made} bytes a buffered read`);
});

test('DIGDD_PEEK leaves the events where they were', ()=>{
    const f = keyboard();
    setBufferSize(f, f.device, 32);
    f.dinput.post({ kind: 'key', code: DIK_A, down: true });
    f.memory.setU32(AT.count, 10);
    f.bridge.call(f.device, 'GetDeviceData',
        [DIDEVICEOBJECTDATA.SIZE, AT.data, AT.count, 1]);
    assert.equal(f.memory.u32(AT.count), 1);
    f.memory.setU32(AT.count, 10);
    f.bridge.call(f.device, 'GetDeviceData',
        [DIDEVICEOBJECTDATA.SIZE, AT.data, AT.count, 0]);
    assert.equal(f.memory.u32(AT.count), 1, 'the peek consumed nothing');
});

test('a foreground device is acquired only while its window is the foreground one', ()=>{
    // Wine's device8.c test_sys_mouse: another window of the program's own
    // in front is DIERR_OTHERAPPHASPRIO; a background device does not care.
    let front = 0x100;
    const f = fixture({ windows: { 0x100: 'top', 0x200: 'top' }, foreground: ()=>front });
    const device = device8(f, GUID_SysMouse, false);
    assert.equal(f.bridge.call(device, 'SetDataFormat', [dataFormat(f.memory, 16)]), DI_OK);
    assert.equal(f.bridge.call(device, 'SetCooperativeLevel', [0x100, 0x4 | 0x2]), DI_OK);
    front = 0x200;
    assert.equal(f.bridge.call(device, 'Acquire', []), 0x80070005 | 0);
    front = 0x100;
    assert.equal(f.bridge.call(device, 'Acquire', []), DI_OK);
    f.bridge.call(device, 'Unacquire', []);
    assert.equal(f.bridge.call(device, 'SetCooperativeLevel', [0x100, 0x8 | 0x2]), DI_OK);
    front = 0x200;
    assert.equal(f.bridge.call(device, 'Acquire', []), DI_OK);
});

test('a foreground device is taken back when another window comes to the front', ()=>{
    // A dialog the program raised over the window that holds the mouse: Windows
    // takes the device back, the cursor shows and the dialog has the mouse; a
    // read is told DIERR_INPUTLOST until the program acquires it again, which
    // it can once its window is in front.
    let front = 0x100;
    /** @type {boolean[]} */
    const held = [];
    const f = fixture({ windows: { 0x100: 'top', 0x200: 'top' }, foreground: ()=>front,
        mouseHeld: value=>held.push(value) });
    const device = device8(f, GUID_SysMouse, false);
    assert.equal(f.bridge.call(device, 'SetDataFormat', [dataFormat(f.memory, 16)]), DI_OK);
    assert.equal(f.bridge.call(device, 'SetCooperativeLevel', [0x100, 0x4 | 0x1]), DI_OK);
    assert.equal(f.bridge.call(device, 'Acquire', []), DI_OK);
    assert.equal(f.dinput.exclusive('mouse'), true);
    front = 0x200;
    assert.equal(f.dinput.exclusive('mouse'), false, 'the dialog has the mouse');
    assert.deepEqual(held, [true, false], 'and the cursor is shown again');
    assert.equal(f.bridge.call(device, 'GetDeviceState', [16, AT.state]), 0x8007001e | 0,
        'DIERR_INPUTLOST');
    assert.equal(f.bridge.call(device, 'Acquire', []), 0x80070005 | 0, 'not while it is behind');
    front = 0x100;
    assert.equal(f.bridge.call(device, 'Acquire', []), DI_OK);
    assert.equal(f.bridge.call(device, 'GetDeviceState', [16, AT.state]), DI_OK);
    assert.deepEqual(held, [true, false, true]);
});

test('the mouse held exclusively is reported; a nonexclusive one and the keyboard are not',
    ()=>{
        // Windows hides the cursor while a program holds the mouse exclusively.
        /** @type {boolean[]} */
        const held = [];
        const f = fixture({ windows: { 0x100: 'top' }, mouseHeld: value=>held.push(value) });
        const held8 = device8(f, GUID_SysMouse, false);
        assert.equal(f.bridge.call(held8, 'SetDataFormat', [dataFormat(f.memory, 16)]), DI_OK);
        assert.equal(f.bridge.call(held8, 'SetCooperativeLevel', [0x100, 0x4 | 0x2]), DI_OK);
        f.bridge.call(held8, 'Acquire', []);
        f.bridge.call(held8, 'Unacquire', []);
        assert.deepEqual(held, [], 'nonexclusive');
        assert.equal(f.bridge.call(held8, 'SetCooperativeLevel', [0x100, 0x4 | 0x1]), DI_OK);
        assert.equal(f.bridge.call(held8, 'Acquire', []), DI_OK);
        assert.equal(f.bridge.call(held8, 'Acquire', []), 1, 'DI_NOEFFECT, no second report');
        assert.equal(f.bridge.call(held8, 'Unacquire', []), DI_OK);
        assert.deepEqual(held, [true, false]);
        const keys = device8(f, GUID_SysKeyboard, false);
        assert.equal(f.bridge.call(keys, 'SetDataFormat', [dataFormat(f.memory, 256)]), DI_OK);
        assert.equal(f.bridge.call(keys, 'SetCooperativeLevel', [0x100, 0x4 | 0x1]), DI_OK);
        f.bridge.call(keys, 'Acquire', []);
        assert.deepEqual(held, [true, false], 'the keyboard hides nothing');
    });

test('an overflowed buffer answers DI_BUFFEROVERFLOW from DirectInput 8, a success', ()=>{
    // Before 8 the oldest events are dropped quietly (Wine's device8.c
    // test_sys_mouse).
    const legacy = keyboard();
    setBufferSize(legacy, legacy.device, 3);
    for (const code of [1, 2, 3, 4])
    {
        legacy.dinput.post({ kind: 'key', code, down: true });
    }
    legacy.memory.setU32(AT.count, 10);
    assert.equal(legacy.bridge.call(legacy.device, 'GetDeviceData',
        [DIDEVICEOBJECTDATA.SIZE, AT.data, AT.count, 0]), DI_OK);

    const f = fixture();
    const device = device8(f, GUID_SysKeyboard, false);
    assert.equal(f.bridge.call(device, 'SetDataFormat', [dataFormat(f.memory, 256)]), DI_OK);
    setBufferSize(f, device, 3);
    for (const code of [1, 2, 3, 4])
    {
        f.dinput.post({ kind: 'key', code, down: true });
    }
    f.memory.setU32(AT.count, 10);
    const result = f.bridge.call(device, 'GetDeviceData',
        [DIDEVICEOBJECTDATA.SIZE_DX8, AT.data, AT.count, 0]);
    assert.equal(result, DI_BUFFEROVERFLOW);
    assert.ok(result >= 0, 'a program testing FAILED() must not see this as an error');
    assert.equal(f.memory.u32(AT.count), 2);
});

test('the caller\'s count is a ceiling on how many are drained', ()=>{
    const f = keyboard();
    setBufferSize(f, f.device, 32);
    for (const code of [1, 2, 3, 4])
    {
        f.dinput.post({ kind: 'key', code, down: true });
    }
    f.memory.setU32(AT.count, 2);
    f.bridge.call(f.device, 'GetDeviceData', [DIDEVICEOBJECTDATA.SIZE, AT.data, AT.count, 0]);
    assert.equal(f.memory.u32(AT.count), 2);
    assert.equal(f.memory.u32(AT.data + DIDEVICEOBJECTDATA.dwOfs), 1, 'oldest first');
});

test('SetEventNotification is signalled when an event arrives', ()=>{
    const f = keyboard();
    assert.equal(f.bridge.call(f.device, 'SetEventNotification', [0x99]), DI_OK);
    f.dinput.post({ kind: 'key', code: DIK_A, down: true });
    assert.deepEqual(f.signalled, [0x99]);
});

test('nothing is signalled for a device with no notification handle', ()=>{
    const f = keyboard();
    f.dinput.post({ kind: 'key', code: DIK_A, down: true });
    assert.deepEqual(f.signalled, []);
});

test('an event for a device nobody created is dropped and says so', ()=>{
    const f = fixture();
    assert.equal(f.dinput.post({ kind: 'key', code: DIK_A, down: true }), false);
});

test('unacquiring stops a device taking events, and acquiring resumes it', ()=>{
    const f = keyboard();
    assert.equal(f.bridge.call(f.device, 'Unacquire', []), DI_OK);
    assert.equal(f.dinput.post({ kind: 'key', code: DIK_A, down: true }), false);
    assert.equal(f.bridge.call(f.device, 'Acquire', []), DI_OK);
    assert.equal(f.dinput.post({ kind: 'key', code: DIK_A, down: true }), true);
});

test('a key held across Unacquire and Acquire reads up', ()=>{
    // device8.c test_sys_keyboard: unacquiring resets the device state, so the
    // key still held when the device is taken back is not reported down.
    const f = keyboard();
    f.dinput.post({ kind: 'key', code: DIK_A, down: true });
    assert.equal(f.bridge.call(f.device, 'GetDeviceState', [256, AT.state]), DI_OK);
    assert.equal(f.memory.bytes[AT.state + DIK_A], KEY_DOWN);

    assert.equal(f.bridge.call(f.device, 'Unacquire', []), DI_OK);
    assert.equal(f.bridge.call(f.device, 'Acquire', []), DI_OK);
    f.memory.bytes.fill(0xcd, AT.state, AT.state + 256);
    assert.equal(f.bridge.call(f.device, 'GetDeviceState', [256, AT.state]), DI_OK);
    const state = [...f.memory.bytes.subarray(AT.state, AT.state + 256)];
    assert.deepEqual(state.flatMap((value, key)=>(value === 0 ? [] : [[key, value]])), []);

    f.dinput.post({ kind: 'key', code: DIK_A, down: false });
    f.dinput.post({ kind: 'key', code: DIK_A, down: true });
    assert.equal(f.bridge.call(f.device, 'GetDeviceState', [256, AT.state]), DI_OK);
    assert.equal(f.memory.bytes[AT.state + DIK_A], KEY_DOWN, 'and a new press is seen');
});

test('the buffer outlives Unacquire, and before 8 it can be read while let go', ()=>{
    // device8.c test_sys_mouse with a buffer of five, move for move. Before
    // DirectInput 8 a read between Unacquire and Acquire is DI_OK and takes
    // an event; from 8 it is DIERR_NOTACQUIRED, and the events it left are
    // what overflows the buffer after the next move.
    for (const [version, whileLetGo, afterwards] of [
        [0x0700, DI_OK, DI_OK], [0x0800, DIERR_NOTACQUIRED, DI_BUFFEROVERFLOW]])
    {
        const f = fixture();
        const name = `0x${version.toString(16)}`;
        const root = version === 0x0800 ? directInput8(f, false) : f.root;
        writeGuid(f.memory, AT.guid, GUID_SysMouse);
        assert.equal(f.bridge.call(root, 'CreateDevice', [AT.guid, AT.out, 0]), DI_OK);
        const device = f.memory.u32(AT.out);
        f.bridge.call(device, 'SetDataFormat', [dataFormat(f.memory, 16)]);
        f.memory.setU32(AT.property + DIPROPDWORD_DATA, 5);
        f.bridge.call(device, 'SetProperty', [DIPROP_BUFFERSIZE, AT.property]);
        const read = ()=>{
            f.memory.setU32(AT.count, 1);
            return f.bridge.call(device, 'GetDeviceData',
                [DIDEVICEOBJECTDATA.SIZE, AT.data, AT.count, 0]);
        };
        const move = ()=>f.dinput.post({ kind: 'mouseMove', x: 10, y: 10 });

        assert.equal(f.bridge.call(device, 'Acquire', []), DI_OK);
        move();
        assert.equal(read(), DI_OK, name);
        assert.equal(f.memory.u32(AT.count), 1);
        move();
        assert.equal(f.bridge.call(device, 'Unacquire', []), DI_OK);
        assert.equal(read(), whileLetGo, name);
        assert.equal(f.memory.u32(AT.count), 1, name);
        assert.equal(f.bridge.call(device, 'Acquire', []), DI_OK);
        move();
        assert.equal(f.bridge.call(device, 'Unacquire', []), DI_OK);
        assert.equal(f.bridge.call(device, 'Acquire', []), DI_OK);
        assert.equal(read(), afterwards, name);
        assert.equal(f.memory.u32(AT.count), 1, name);
    }
});

test('acquiring what is acquired, or releasing what is not, has no effect and says so', ()=>{
    // device8.c test_sys_mouse and test_sys_keyboard: DI_NOEFFECT, which is
    // S_FALSE -- a success, so a program testing FAILED() carries on.
    for (const guid of [GUID_SysMouse, GUID_SysKeyboard])
    {
        const f = fixture();
        const device = createDevice(f, guid);
        const size = guid === GUID_SysMouse ? 16 : 256;
        assert.equal(f.bridge.call(device, 'SetDataFormat', [dataFormat(f.memory, size)]), DI_OK);
        assert.equal(f.bridge.call(device, 'Unacquire', []), DI_NOEFFECT, guid);
        assert.equal(f.bridge.call(device, 'Acquire', []), DI_OK, guid);
        assert.equal(f.bridge.call(device, 'Acquire', []), DI_NOEFFECT, guid);
        assert.equal(f.bridge.call(device, 'Unacquire', []), DI_OK, guid);
    }
});

test('an acquired device refuses a new buffer size or cooperative level', ()=>{
    // joystick8.c: SetCooperativeLevel and SetProperty(DIPROP_BUFFERSIZE)
    // answer DIERR_ACQUIRED while the device is held, and change nothing.
    const f = keyboard();
    setBufferSize(f, f.device, 8);
    f.dinput.post({ kind: 'key', code: DIK_A, down: true });
    f.memory.setU32(AT.property + DIPROPDWORD_DATA, 64);
    assert.equal(f.bridge.call(f.device, 'SetProperty', [DIPROP_BUFFERSIZE, AT.property]),
        DIERR_ACQUIRED);
    assert.equal(f.bridge.call(f.device, 'SetCooperativeLevel', [0x1234, 0x5]),
        DIERR_ACQUIRED);
    assert.equal(f.dinput.device(GUID_SysKeyboard).bufferSize, 8);
    assert.equal(f.dinput.device(GUID_SysKeyboard).queued, 1, 'and the queue is left alone');

    assert.equal(f.bridge.call(f.device, 'Unacquire', []), DI_OK);
    assert.equal(f.bridge.call(f.device, 'SetCooperativeLevel', [0x1234, 0x5]), DI_OK);
    assert.equal(f.bridge.call(f.device, 'SetProperty', [DIPROP_BUFFERSIZE, AT.property]),
        DI_OK);
    assert.equal(f.dinput.device(GUID_SysKeyboard).bufferSize, 64);
});

test('a device is held exclusively only while acquired at an exclusive level', ()=>{
    const f = fixture();
    const device = createDevice(f, GUID_SysMouse);
    f.bridge.call(device, 'SetDataFormat', [dataFormat(f.memory, 16)]);
    assert.equal(f.bridge.call(device, 'SetCooperativeLevel', [0x1234, 0x1 | 0x4]), DI_OK);
    assert.equal(f.dinput.exclusive('mouse'), false, 'asked for, not yet acquired');
    f.bridge.call(device, 'Acquire', []);
    assert.equal(f.dinput.exclusive('mouse'), true);
    assert.equal(f.dinput.exclusive('keyboard'), false);
    f.bridge.call(device, 'Unacquire', []);
    assert.equal(f.dinput.exclusive('mouse'), false);
    assert.equal(f.bridge.call(device, 'SetCooperativeLevel', [0x1234, 0x2 | 0x4]), DI_OK);
    f.bridge.call(device, 'Acquire', []);
    assert.equal(f.dinput.exclusive('mouse'), false, 'DISCL_NONEXCLUSIVE shares it');
});

test('Poll has nothing to do, and says so from DirectInput 7 on', ()=>{
    // joystick8.c, for a device that does not need polling -- DIDC_ATTACHED
    // | DIDC_EMULATED without DIDC_POLLEDDEVICE, which is what GetCapabilities
    // says of the system pair: DIERR_NOTACQUIRED while it is not held, then
    // DI_OK for a program of a version before 7 and DI_NOEFFECT from 7.
    for (const [version, answer] of [[0x0500, DI_OK], [0x0700, DI_NOEFFECT]])
    {
        const f = fixture();
        assert.equal(f.dinput.libraries['DINPUT.dll']
            .DirectInputCreateA.handler([INSTANCE, version, AT.out, 0]), DI_OK);
        const root = f.memory.u32(AT.out);
        writeGuid(f.memory, AT.guid, GUID_SysMouse);
        assert.equal(f.bridge.call(root, 'CreateDevice', [AT.guid, AT.out, 0]), DI_OK);
        const adapter = f.bridge.recordAt(f.memory.u32(AT.out)).object;
        const device = f.bridge.publishInterface(adapter, IID_IDirectInputDevice2A);
        assert.equal(f.bridge.call(device, 'SetDataFormat', [dataFormat(f.memory, 16)]), DI_OK);
        assert.equal(f.bridge.call(device, 'Poll'), DIERR_NOTACQUIRED, `0x${version.toString(16)}`);
        assert.equal(f.bridge.call(device, 'Acquire'), DI_OK);
        assert.equal(f.bridge.call(device, 'Poll'), answer, `0x${version.toString(16)}`);
    }
    const f = fixture();
    const device = device8(f, GUID_SysKeyboard, false);
    assert.equal(f.bridge.call(device, 'Poll'), DIERR_NOTACQUIRED);
    f.bridge.call(device, 'SetDataFormat', [dataFormat(f.memory, 256)]);
    f.bridge.call(device, 'Acquire');
    assert.equal(f.bridge.call(device, 'Poll'), DI_NOEFFECT);
});

test('SetCooperativeLevel checks its level and its window as Windows does', ()=>{
    // device8.c test_sys_mouse, call for call, and joystick8.c's (NULL, 0).
    const TOP = 0x100;
    const CHILD = 0x200;
    const E_HANDLE = 0x80070006 | 0;
    const EXCLUSIVE = 0x1;
    const NONEXCLUSIVE = 0x2;
    const FOREGROUND = 0x4;
    const BACKGROUND = 0x8;
    const f = fixture({ windows: { [TOP]: 'top', [CHILD]: 'child' } });
    const device = device8(f, GUID_SysMouse, false);
    /** @param {number} hwnd @param {number} flags */
    const level = (hwnd, flags)=>f.bridge.call(device, 'SetCooperativeLevel', [hwnd, flags]);
    assert.equal(level(0, 0), DIERR_INVALIDPARAM);
    assert.deepEqual([
        level(0, FOREGROUND), level(0, FOREGROUND | EXCLUSIVE), level(0, FOREGROUND | NONEXCLUSIVE),
        level(0, BACKGROUND), level(0, BACKGROUND | EXCLUSIVE), level(0, BACKGROUND | NONEXCLUSIVE),
    ], [DIERR_INVALIDPARAM, E_HANDLE, E_HANDLE, DIERR_INVALIDPARAM, E_HANDLE, DI_OK]);
    assert.deepEqual([
        level(TOP, FOREGROUND), level(TOP, FOREGROUND | EXCLUSIVE),
        level(TOP, FOREGROUND | NONEXCLUSIVE), level(TOP, BACKGROUND),
        level(TOP, BACKGROUND | EXCLUSIVE), level(TOP, BACKGROUND | NONEXCLUSIVE),
    ], [DIERR_INVALIDPARAM, DI_OK, DI_OK, DIERR_INVALIDPARAM, DIERR_UNSUPPORTED, DI_OK]);
    assert.deepEqual([
        level(CHILD, FOREGROUND), level(CHILD, FOREGROUND | EXCLUSIVE),
        level(CHILD, FOREGROUND | NONEXCLUSIVE), level(CHILD, BACKGROUND),
        level(CHILD, BACKGROUND | EXCLUSIVE), level(CHILD, BACKGROUND | NONEXCLUSIVE),
    ], [DIERR_INVALIDPARAM, E_HANDLE, E_HANDLE, DIERR_INVALIDPARAM, E_HANDLE, E_HANDLE]);
    assert.equal(level(0x300, FOREGROUND | NONEXCLUSIVE), E_HANDLE, 'a handle to no window');
    assert.equal(level(TOP, FOREGROUND | BACKGROUND | NONEXCLUSIVE), DIERR_INVALIDPARAM);
    assert.equal(level(TOP, FOREGROUND | EXCLUSIVE | NONEXCLUSIVE), DIERR_INVALIDPARAM);

    // test_sys_keyboard: a DirectInput 5 keyboard is never exclusive.
    for (const [version, foreground, background] of [
        [0x0500, DIERR_INVALIDPARAM, DIERR_INVALIDPARAM], [0x0700, DI_OK, DIERR_UNSUPPORTED]])
    {
        assert.equal(f.dinput.libraries['DINPUT.dll']
            .DirectInputCreateA.handler([INSTANCE, version, AT.out, 0]), DI_OK);
        const root = f.memory.u32(AT.out);
        writeGuid(f.memory, AT.guid, GUID_SysKeyboard);
        assert.equal(f.bridge.call(root, 'CreateDevice', [AT.guid, AT.out, 0]), DI_OK);
        const keys = f.memory.u32(AT.out);
        const name = `0x${version.toString(16)}`;
        assert.equal(f.bridge.call(keys, 'SetCooperativeLevel', [TOP, FOREGROUND | EXCLUSIVE]),
            foreground, name);
        assert.equal(f.bridge.call(keys, 'SetCooperativeLevel', [TOP, BACKGROUND | EXCLUSIVE]),
            background, name);
        assert.equal(f.bridge.call(keys, 'SetCooperativeLevel', [0, FOREGROUND | EXCLUSIVE]),
            E_HANDLE, name);
        assert.equal(f.bridge.call(keys, 'SetCooperativeLevel', [TOP, FOREGROUND | NONEXCLUSIVE]),
            DI_OK, name);
    }
});

test('GetCapabilities fills DIDEVCAPS and needs a header that declares its size', ()=>{
    const f = keyboard();
    assert.equal(f.bridge.call(f.device, 'GetCapabilities', [AT.caps]),
        DIERR_INVALIDPARAM);
    f.memory.setU32(AT.caps + DIDEVCAPS.dwSize, DIDEVCAPS.SIZE);
    assert.equal(f.bridge.call(f.device, 'GetCapabilities', [AT.caps]), DI_OK);
    assert.equal(f.memory.u32(AT.caps + DIDEVCAPS.dwAxes), 0);
    // device8.c test_sys_keyboard: 128, not the 256 bytes of its state.
    assert.equal(f.memory.u32(AT.caps + DIDEVCAPS.dwButtons), 128);
});

test('a mouse reports three axes and the five buttons a host can press', ()=>{
    // device8.c test_sys_mouse: 3 or 5 buttons, as the hardware has -- and
    // left, right, middle and the two side buttons are the five a page gives.
    const f = mouse();
    f.memory.setU32(AT.caps + DIDEVCAPS.dwSize, DIDEVCAPS.SIZE);
    f.bridge.call(f.device, 'GetCapabilities', [AT.caps]);
    assert.equal(f.memory.u32(AT.caps + DIDEVCAPS.dwAxes), 3);
    assert.equal(f.memory.u32(AT.caps + DIDEVCAPS.dwButtons), 5);
});

test('GetCapabilities names the device type in the codes of the version that made it', ()=>{
    // device8.c test_sys_mouse and test_sys_keyboard: the family in the low
    // byte and the subtype above it, DI8DEVTYPE_* from 8 and DIDEVTYPE_*
    // before it -- the mouse's subtype unknown, the keyboard's PC enhanced.
    const f = fixture();
    const root8 = directInput8(f, false);
    const cases = [
        [f.root, GUID_SysMouse, 0x0102],
        [f.root, GUID_SysKeyboard, 0x0403],
        [root8, GUID_SysMouse, 0x0112],
        [root8, GUID_SysKeyboard, 0x0413],
    ];
    for (const [root, guid, devType] of /** @type {[number, string, number][]} */ (cases))
    {
        writeGuid(f.memory, AT.guid, guid);
        assert.equal(f.bridge.call(root, 'CreateDevice', [AT.guid, AT.out, 0]), DI_OK);
        const device = f.memory.u32(AT.out);
        f.memory.setU32(AT.caps + DIDEVCAPS.dwSize, DIDEVCAPS.SIZE);
        assert.equal(f.bridge.call(device, 'GetCapabilities', [AT.caps]), DI_OK);
        assert.equal(f.memory.u32(AT.caps + DIDEVCAPS.dwDevType), devType,
            `${guid} from ${f.bridge.recordAt(root).id}`);
        // DIDC_ATTACHED | DIDC_EMULATED, as both tests expect of the system pair.
        assert.equal(f.memory.u32(AT.caps + DIDEVCAPS.dwFlags), 0x5);
    }
});

test('a device asked for a later generation keeps its version\'s device type', ()=>{
    const f = mouse();
    const adapter = f.bridge.recordAt(f.device).object;
    const device7 = f.bridge.publishInterface(adapter, IID_IDirectInputDevice7A);
    f.memory.setU32(AT.caps + DIDEVCAPS.dwSize, DIDEVCAPS.SIZE);
    assert.equal(f.bridge.call(device7, 'GetCapabilities', [AT.caps]), DI_OK);
    assert.equal(f.memory.u32(AT.caps + DIDEVCAPS.dwDevType), 0x0102);
});

const E_POINTER = 0x80004003 | 0;
const DIERR_NOTFOUND = 0x80070002 | 0;
const DIDFT_ALL = 0;
const DIDFT_AXIS = 0x03;
const DIDFT_RELAXIS = 0x01;
const DIDFT_PSHBUTTON = 0x04;
const DIDFT_TGLBUTTON = 0x08;
const DIDFT_FFACTUATOR = 0x01000000;
const DIDOI_ASPECTPOSITION = 0x100;
const DIPH_DEVICE = 0;
const DIPH_BYOFFSET = 1;
const DIPH_BYID = 2;
const DIPH_BYUSAGE = 3;
/** @param {number} instance */
const DIDFT_MAKEINSTANCE = instance=>instance << 8;
const GUID_XAxis = '{A36D02E0-C9F3-11CF-BFC7-444553540000}';
const GUID_YAxis = '{A36D02E1-C9F3-11CF-BFC7-444553540000}';
const GUID_ZAxis = '{A36D02E2-C9F3-11CF-BFC7-444553540000}';
const GUID_Button = '{A36D02F0-C9F3-11CF-BFC7-444553540000}';
const GUID_Key = '{55728220-D33C-11CF-BFC7-444553540000}';
const GUID_NULL = '{00000000-0000-0000-0000-000000000000}';

/**
 * A device made by an IDirectInput8 root, in the width asked for.
 *
 * @param {any} f @param {string} guid @param {boolean} wide
 */
function device8(f, guid, wide){
    const root8 = directInput8(f, wide);
    writeGuid(f.memory, AT.guid, guid);
    assert.equal(f.bridge.call(root8, 'CreateDevice', [AT.guid, AT.out, 0]), DI_OK);
    return f.memory.u32(AT.out);
}

/**
 * The fields of a DIDEVICEOBJECTINSTANCE that Wine's device8.c checks, read
 * from bytes the seam wrote.
 *
 * @param {Uint8Array} bytes @param {boolean} wide
 */
function objectInstance(bytes, wide){
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const O = DIDEVICEOBJECTINSTANCE;
    let name = '';
    for (let index = 0; index < O.NAME_CHARS; index++)
    {
        const code = wide ? view.getUint16(O.tszName + index * 2, true)
            : bytes[O.tszName + index];
        if (code === 0)
        {
            break;
        }
        name += String.fromCharCode(code);
    }
    return {
        dwSize: view.getUint32(O.dwSize, true),
        guidType: formatGuid(bytes.subarray(O.guidType, O.guidType + 16)),
        dwOfs: view.getUint32(O.dwOfs, true),
        dwType: view.getUint32(O.dwType, true),
        dwFlags: view.getUint32(O.dwFlags, true),
        name,
    };
}

test('GetDeviceInfo describes the device in the interface\'s width and version', ()=>{
    // device8.c test_sys_mouse and test_sys_keyboard: both instance sizes
    // are accepted, each GUID is the device's own, and the type is the one
    // GetCapabilities gives.
    const f = fixture();
    const mouse8 = device8(f, GUID_SysMouse, true);
    f.memory.bytes.fill(0xaa, AT.state, AT.state + 0x500);
    f.memory.setU32(AT.state, DIDEVICEINSTANCE.SIZE_W);
    assert.equal(f.bridge.call(mouse8, 'GetDeviceInfo', [AT.state]), DI_OK);
    assert.equal(f.memory.u32(AT.state + DIDEVICEINSTANCE.dwSize), DIDEVICEINSTANCE.SIZE_W);
    assert.equal(readGuid(viewOf(f.memory),
        AT.state + DIDEVICEINSTANCE.guidInstance), GUID_SysMouse);
    assert.equal(readGuid(viewOf(f.memory),
        AT.state + DIDEVICEINSTANCE.guidProduct), GUID_SysMouse);
    assert.equal(f.memory.u32(AT.state + DIDEVICEINSTANCE.dwDevType), 0x0112);
    assert.equal(readWide(f.memory, AT.state + DIDEVICEINSTANCE.tszInstanceName, 260), 'Mouse');
    assert.equal(readWide(f.memory,
        AT.state + DIDEVICEINSTANCE.tszInstanceName + 520, 260), 'Mouse');
    const ffDriver = AT.state + DIDEVICEINSTANCE.tszInstanceName + 1040;
    assert.equal(readGuid(viewOf(f.memory),
        ffDriver), GUID_NULL);
    assert.equal(f.memory.u32(ffDriver + 16), 0, 'wUsagePage and wUsage');
    assert.equal(f.memory.bytes[AT.state + DIDEVICEINSTANCE.SIZE_W], 0xaa);

    // DIDEVICEINSTANCE_DX3W ends where guidFFDriver would begin.
    f.memory.bytes.fill(0xaa, AT.state, AT.state + 0x500);
    f.memory.setU32(AT.state, DIDEVICEINSTANCE.SIZE_DX3_W);
    assert.equal(f.bridge.call(mouse8, 'GetDeviceInfo', [AT.state]), DI_OK);
    assert.equal(f.memory.u32(AT.state + DIDEVICEINSTANCE.dwDevType), 0x0112);
    assert.equal(f.memory.bytes[AT.state + DIDEVICEINSTANCE.SIZE_DX3_W], 0xaa,
        'nothing past the size the caller declared');

    const keyboardA = createDevice(f, GUID_SysKeyboard);
    f.memory.setU32(AT.state, DIDEVICEINSTANCE.SIZE_A);
    assert.equal(f.bridge.call(keyboardA, 'GetDeviceInfo', [AT.state]), DI_OK);
    assert.equal(f.memory.u32(AT.state + DIDEVICEINSTANCE.dwDevType), 0x0403);
    assert.equal(readAnsi(f.memory,
        AT.state + DIDEVICEINSTANCE.tszInstanceName, 260), 'Keyboard');
    f.memory.setU32(AT.state, DIDEVICEINSTANCE.SIZE_DX3_A);
    assert.equal(f.bridge.call(keyboardA, 'GetDeviceInfo', [AT.state]), DI_OK);

    f.memory.setU32(AT.state, DIDEVICEINSTANCE.SIZE_A);
    assert.equal(f.bridge.call(mouse8, 'GetDeviceInfo', [AT.state]), DIERR_INVALIDPARAM,
        'an ANSI size through a W interface');
    assert.equal(f.bridge.call(mouse8, 'GetDeviceInfo', [0]), E_POINTER);
});

/**
 * What a callback was shown, put where it can be read after: the next one is shown its own
 * in the same place.
 *
 * @param {any} f @param {number} index  the callback's
 */
function shown(f, index){
    const at = 0xa0000 + index * 0x800;
    f.memory.bytes.set(f.calls[index].seen, at);
    return at;
}

test('an enumeration made again shows its items where the last one did', async()=>{
    const f = fixture();
    const device = device8(f, GUID_SysMouse, true);
    /** @param {number} object @param {string} method @param {number[]} args */
    const shownAt = async(object, method, args)=>{
        f.calls.length = 0;
        assert.equal(await f.bridge.callAsync(object, method, args), DI_OK);
        return new Set(f.calls.map(call=>call.args[0]));
    };
    const asked = /** @type {[number, string, number[]][]} */ ([
        [f.root, 'EnumDevices', [0, 0x20, 0, 0]], [device, 'EnumObjects', [0x20, 0, DIDFT_ALL]],
    ]);
    for (const [object, method, args] of asked)
    {
        const first = await shownAt(object, method, args);
        assert.equal(first.size, 1, 'one block for them all');
        assert.deepEqual(await shownAt(object, method, args), first);
    }
});

test('EnumObjects runs the callback once per object of the types asked for', async()=>{
    const f = fixture();
    const device = device8(f, GUID_SysMouse, true);
    f.memory.setU32(AT.caps + DIDEVCAPS.dwSize, DIDEVCAPS.SIZE);
    assert.equal(f.bridge.call(device, 'GetCapabilities', [AT.caps]), DI_OK);
    const axes = f.memory.u32(AT.caps + DIDEVCAPS.dwAxes);
    const buttons = f.memory.u32(AT.caps + DIDEVCAPS.dwButtons);

    // device8.c: the axes and buttons together are what GetCapabilities
    // counted, and the axes alone are three.
    assert.equal(await f.bridge.callAsync(device, 'EnumObjects',
        [0x20, 0x99, DIDFT_AXIS | DIDFT_PSHBUTTON]), DI_OK);
    assert.equal(f.calls.length, axes + buttons);
    assert.ok(f.calls.every(call=>call.entry === 0x20 && call.args[1] === 0x99));
    f.calls.length = 0;
    assert.equal(await f.bridge.callAsync(device, 'EnumObjects', [0x20, 0, DIDFT_AXIS]), DI_OK);
    assert.equal(f.calls.length, 3);

    f.calls.length = 0;
    assert.equal(await f.bridge.callAsync(device, 'EnumObjects', [0x20, 0, DIDFT_ALL]), DI_OK);
    const seen = f.calls.map(call=>objectInstance(call.seen, true));
    const expected = [
        [GUID_XAxis, 0x0, DIDFT_RELAXIS | DIDFT_MAKEINSTANCE(0), DIDOI_ASPECTPOSITION, 'X-axis'],
        [GUID_YAxis, 0x4, DIDFT_RELAXIS | DIDFT_MAKEINSTANCE(1), DIDOI_ASPECTPOSITION, 'Y-axis'],
        [GUID_ZAxis, 0x8, DIDFT_RELAXIS | DIDFT_MAKEINSTANCE(2), DIDOI_ASPECTPOSITION, 'Wheel'],
        [GUID_Button, 0xc, DIDFT_PSHBUTTON | DIDFT_MAKEINSTANCE(3), 0, 'Button 0'],
        [GUID_Button, 0xd, DIDFT_PSHBUTTON | DIDFT_MAKEINSTANCE(4), 0, 'Button 1'],
    ];
    expected.forEach(([guidType, dwOfs, dwType, dwFlags, name], index)=>{
        assert.deepEqual(seen[index], {
            dwSize: DIDEVICEOBJECTINSTANCE.SIZE_W, guidType, dwOfs, dwType, dwFlags, name,
        });
    });
});

test('only DIENUM_STOP ends an object enumeration', async()=>{
    const f = fixture();
    const device = device8(f, GUID_SysMouse, false);
    // device8.c check_object_count_bad_retval: -1 is not a stop.
    f.answers.push(-1, -1);
    assert.equal(await f.bridge.callAsync(device, 'EnumObjects', [0x20, 0, DIDFT_AXIS]), DI_OK);
    assert.equal(f.calls.length, 3);
    f.calls.length = 0;
    f.answers.push(1, DIENUM_STOP);
    assert.equal(await f.bridge.callAsync(device, 'EnumObjects', [0x20, 0, DIDFT_ALL]), DI_OK);
    assert.equal(f.calls.length, 2);
    assert.equal(objectInstance(f.calls[0].seen, false).name, 'X-axis', 'in the ANSI width');
    assert.equal(objectInstance(f.calls[0].seen, false).dwSize, DIDEVICEOBJECTINSTANCE.SIZE_A);

    f.calls.length = 0;
    assert.equal(await f.bridge.callAsync(device, 'EnumObjects',
        [0x20, 0, DIDFT_ALL | DIDFT_FFACTUATOR]), DI_OK);
    assert.equal(f.calls.length, 0, 'nothing here has an actuator');
    assert.equal(await f.bridge.callAsync(device, 'EnumObjects', [0, 0, DIDFT_ALL]),
        DIERR_INVALIDPARAM);
});

test('the keyboard\'s objects are its keys, one per DIK code, in code order', async()=>{
    const f = fixture();
    const device = device8(f, GUID_SysKeyboard, true);
    assert.equal(await f.bridge.callAsync(device, 'EnumObjects', [0x20, 0, DIDFT_ALL]), DI_OK);
    const keys = f.calls.map(call=>objectInstance(call.seen, true));
    assert.ok(keys.length > 100, `a full keyboard, not ${keys.length} keys`);
    // device8.c test_sys_keyboard's first five, names included.
    assert.deepEqual(keys.slice(0, 5).map(key=>[key.guidType, key.dwOfs, key.dwType, key.name]), [
        [GUID_Key, 0x01, DIDFT_PSHBUTTON | DIDFT_MAKEINSTANCE(0x01), 'Esc'],
        [GUID_Key, 0x02, DIDFT_PSHBUTTON | DIDFT_MAKEINSTANCE(0x02), '1'],
        [GUID_Key, 0x03, DIDFT_PSHBUTTON | DIDFT_MAKEINSTANCE(0x03), '2'],
        [GUID_Key, 0x04, DIDFT_PSHBUTTON | DIDFT_MAKEINSTANCE(0x04), '3'],
        [GUID_Key, 0x05, DIDFT_PSHBUTTON | DIDFT_MAKEINSTANCE(0x05), '4'],
    ]);
    const offsets = keys.map(key=>key.dwOfs);
    assert.deepEqual(offsets, [...offsets].sort((a, b)=>a - b));
    assert.ok(keys.every(key=>key.name !== ''), 'every key has a name');
    const byOffset = new Map(keys.map(key=>[key.dwOfs, key.name]));
    assert.equal(byOffset.get(DIK_A), 'A');
    assert.equal(byOffset.get(0xc8), 'Up', 'DIK_UP, an extended key');
});

test('GetObjectInfo finds an object by offset or by id, and not by usage', ()=>{
    const f = fixture();
    const mouse8 = device8(f, GUID_SysMouse, true);
    f.memory.setU32(AT.state, DIDEVICEOBJECTINSTANCE.SIZE_W);
    // device8.c test_sys_mouse, call for call.
    assert.equal(f.bridge.call(mouse8, 'GetObjectInfo', [AT.state, 0x00010030, DIPH_BYUSAGE]),
        DIERR_UNSUPPORTED);
    assert.equal(f.bridge.call(mouse8, 'GetObjectInfo', [AT.state, 4, DIPH_BYOFFSET]), DI_OK);
    assert.deepEqual(objectInstance(f.memory.bytes.subarray(AT.state), true), {
        dwSize: DIDEVICEOBJECTINSTANCE.SIZE_W, guidType: GUID_YAxis, dwOfs: 4,
        dwType: DIDFT_RELAXIS | DIDFT_MAKEINSTANCE(1), dwFlags: DIDOI_ASPECTPOSITION,
        name: 'Y-axis',
    });
    assert.equal(f.bridge.call(mouse8, 'GetObjectInfo', [AT.state, 7, DIPH_BYOFFSET]),
        DIERR_NOTFOUND);
    assert.equal(f.bridge.call(mouse8, 'GetObjectInfo',
        [AT.state, DIDFT_TGLBUTTON | DIDFT_MAKEINSTANCE(3), DIPH_BYID]), DIERR_NOTFOUND);
    assert.equal(f.bridge.call(mouse8, 'GetObjectInfo',
        [AT.state, DIDFT_PSHBUTTON | DIDFT_MAKEINSTANCE(3), DIPH_BYID]), DI_OK);
    assert.equal(objectInstance(f.memory.bytes.subarray(AT.state), true).name, 'Button 0');
    assert.equal(f.bridge.call(mouse8, 'GetObjectInfo', [AT.state, 4, DIPH_DEVICE]),
        DIERR_INVALIDPARAM);

    // test_sys_keyboard: a key's offset is its DIK code, and so is its instance.
    const keyboard8 = device8(f, GUID_SysKeyboard, true);
    assert.equal(f.bridge.call(keyboard8, 'GetObjectInfo', [AT.state, 2, DIPH_BYOFFSET]),
        DI_OK);
    assert.equal(objectInstance(f.memory.bytes.subarray(AT.state), true).name, '1');
    assert.equal(f.bridge.call(keyboard8, 'GetObjectInfo', [AT.state, 423, DIPH_BYOFFSET]),
        DIERR_NOTFOUND);
    assert.equal(f.bridge.call(keyboard8, 'GetObjectInfo',
        [AT.state, DIDFT_PSHBUTTON | DIDFT_MAKEINSTANCE(3), DIPH_BYID]), DI_OK);
    assert.equal(objectInstance(f.memory.bytes.subarray(AT.state), true).dwOfs, 3);
});

test('GetObjectInfo writes the structure size the caller declared, and no more', ()=>{
    const f = fixture();
    const mouseA = createDevice(f, GUID_SysMouse);
    f.memory.bytes.fill(0xaa, AT.state, AT.state + 0x300);
    f.memory.setU32(AT.state, DIDEVICEOBJECTINSTANCE.SIZE_DX3_A);
    assert.equal(f.bridge.call(mouseA, 'GetObjectInfo', [AT.state, 0, DIPH_BYOFFSET]), DI_OK);
    assert.equal(objectInstance(f.memory.bytes.subarray(AT.state), false).name, 'X-axis');
    assert.equal(f.memory.u32(AT.state), DIDEVICEOBJECTINSTANCE.SIZE_DX3_A);
    assert.equal(f.memory.bytes[AT.state + DIDEVICEOBJECTINSTANCE.SIZE_DX3_A], 0xaa);
    f.memory.setU32(AT.state, DIDEVICEOBJECTINSTANCE.SIZE_W);
    assert.equal(f.bridge.call(mouseA, 'GetObjectInfo', [AT.state, 0, DIPH_BYOFFSET]),
        DIERR_INVALIDPARAM, 'a W size through an ANSI interface');
    assert.equal(f.bridge.call(mouseA, 'GetObjectInfo', [0, 0, DIPH_BYOFFSET]), E_POINTER);
});

test('GetDeviceStatus knows the two devices and nothing else', ()=>{
    const f = fixture();
    writeGuid(f.memory, AT.guid, GUID_SysMouse);
    assert.equal(f.bridge.call(f.root, 'GetDeviceStatus', [AT.guid]), DI_OK);
    writeGuid(f.memory, AT.guid, '{11111111-2222-3333-4444-555555555555}');
    assert.equal(f.bridge.call(f.root, 'GetDeviceStatus', [AT.guid]), DIERR_DEVICENOTREG);
});

/**
 * A DirectInput 8 object, published through the interface the caller names.
 *
 * @param {any} f @param {boolean} wide
 */
function directInput8(f, wide){
    writeGuid(f.memory, AT.iid, wide ? IID_IDirectInput8W : IID_IDirectInput8A);
    assert.equal(f.dinput.libraries['DINPUT8.dll']
        .DirectInput8Create.handler([INSTANCE, 0x0800, AT.iid, AT.out, 0]), DI_OK);
    return f.memory.u32(AT.out);
}

test('EnumDevices describes the mouse and the keyboard to the callback', async()=>{
    const f = fixture();
    const root8 = directInput8(f, true);
    assert.equal(await f.bridge.callAsync(root8, 'EnumDevices', [0, 0x7777, 0x9999, 0]),
        DI_OK);
    assert.equal(f.calls.length, 2, 'there is one callback per attached device');
    assert.equal(f.calls[0].entry, 0x7777);
    assert.equal(f.calls[0].args[1], 0x9999, 'the caller\'s context is passed through');

    // Wine's order: the pointer's class is enumerated first, then the
    // keyboard's, and each is written in the width of the W vtable that ran it.
    const mouseInstance = shown(f, 0);
    assert.equal(f.memory.u32(mouseInstance + DIDEVICEINSTANCE.dwSize),
        DIDEVICEINSTANCE.SIZE_W);
    assert.equal(readGuid(viewOf(f.memory),
        mouseInstance + DIDEVICEINSTANCE.guidInstance),
    GUID_SysMouse);
    // DI8DEVTYPEMOUSE_UNKNOWN, what joystick8.c's enumeration expects of the
    // system mouse on Windows and what GetCapabilities and GetDeviceInfo say.
    assert.equal(f.memory.u32(mouseInstance + DIDEVICEINSTANCE.dwDevType), 0x0112);
    assert.equal(readWide(f.memory,
        mouseInstance + DIDEVICEINSTANCE.tszInstanceName, 260), 'Mouse');
    assert.equal(readWide(f.memory,
        mouseInstance + DIDEVICEINSTANCE.tszInstanceName + 260 * 2, 260), 'Mouse');

    const keyboardInstance = shown(f, 1);
    assert.equal(readGuid(viewOf(f.memory),
        keyboardInstance + DIDEVICEINSTANCE.guidInstance),
    GUID_SysKeyboard);
    assert.equal(f.memory.u32(keyboardInstance + DIDEVICEINSTANCE.dwDevType), 0x0413);
    assert.equal(readWide(f.memory,
        keyboardInstance + DIDEVICEINSTANCE.tszInstanceName, 260), 'Keyboard');
});

test('a second device\'s callback answers on the same thread as the first', async()=>{
    // NFS: Most Wanted's demo enumerates all devices, and its callback
    // creates and acquires each one right there -- so the mouse's callback
    // does not return to `enumerate`'s loop until well after an await. A
    // loop that asked the bridge for "the current thread" again for the
    // keyboard would be asking after that await, when the processor may
    // belong to another thread entirely; the bridge's own contract is to
    // refuse a callback in that position rather than guess. `enumerate` is
    // required to name the thread once, before its first await, and use
    // that same name for every device -- which this pins by giving a fresh
    // token on every ask and requiring both calls to have taken the first.
    const f = fixture();
    const root8 = directInput8(f, true);
    assert.equal(await f.bridge.callAsync(root8, 'EnumDevices', [0, 0x7777, 0x9999, 0]),
        DI_OK);
    assert.equal(f.calls.length, 2);
    assert.equal(f.calls[0].thread, 'thread-token-1');
    assert.equal(f.calls[1].thread, 'thread-token-1',
        'the keyboard\'s callback names the same thread the mouse\'s did');
});

test('an interface before 8 uses the older device-type codes', async()=>{
    const f = fixture();
    assert.equal(await f.bridge.callAsync(f.root, 'EnumDevices', [0, 0x20, 0, 0]), DI_OK);
    assert.equal(f.calls.length, 2);
    const mouseInstance = shown(f, 0);
    assert.equal(f.memory.u32(mouseInstance + DIDEVICEINSTANCE.dwSize),
        DIDEVICEINSTANCE.SIZE_A);
    assert.equal(f.memory.u32(mouseInstance + DIDEVICEINSTANCE.dwDevType), 0x0102);
    assert.equal(readAnsi(f.memory,
        mouseInstance + DIDEVICEINSTANCE.tszInstanceName, 260), 'Mouse');
    assert.equal(f.memory.u32(shown(f, 1) + DIDEVICEINSTANCE.dwDevType), 0x0403);
});

test('a class filter narrows the enumeration to that class', async()=>{
    const f = fixture();
    assert.equal(await f.bridge.callAsync(f.root, 'EnumDevices', [3, 0x20, 0, 0]), DI_OK);
    assert.equal(f.calls.length, 1, 'the keyboard class names only the keyboard');
    assert.equal(readAnsi(f.memory,
        f.calls[0].args[0] + DIDEVICEINSTANCE.tszInstanceName, 260), 'Keyboard');
});

test('the pointer class names the mouse, and nothing else', async()=>{
    const f = fixture();
    assert.equal(await f.bridge.callAsync(f.root, 'EnumDevices', [2, 0x20, 0, 0]), DI_OK);
    assert.equal(f.calls.length, 1);
    assert.equal(f.memory.u32(f.calls[0].args[0] + DIDEVICEINSTANCE.dwDevType), 0x0102);
});

test('a specific device type asks for one device rather than a class', async()=>{
    const f = fixture();
    const root8 = directInput8(f, false);
    assert.equal(await f.bridge.callAsync(root8, 'EnumDevices', [0x13, 0x20, 0, 0]), DI_OK);
    assert.equal(f.calls.length, 1);
    assert.equal(f.memory.u32(f.calls[0].args[0] + DIDEVICEINSTANCE.dwDevType), 0x0413);
});

test('a callback that answers DIENUM_STOP ends the enumeration', async()=>{
    const f = fixture();
    const root8 = directInput8(f, true);
    f.answers.push(DIENUM_STOP);
    assert.equal(await f.bridge.callAsync(root8, 'EnumDevices', [0, 0x20, 0, 0]), DI_OK);
    assert.equal(f.calls.length, 1, 'the device after the refusal is never described');
});

test('a force-feedback request lists nothing, because nothing here rumbles', async()=>{
    const f = fixture();
    const root8 = directInput8(f, true);
    assert.equal(await f.bridge.callAsync(root8, 'EnumDevices', [0, 0x20, 0, 0x100]), DI_OK);
    assert.equal(f.calls.length, 0);
});

test('DIEDFL_ATTACHEDONLY still lists both system devices', async()=>{
    const f = fixture();
    const root8 = directInput8(f, true);
    assert.equal(await f.bridge.callAsync(root8, 'EnumDevices', [0, 0x20, 0, 1]), DI_OK);
    assert.equal(f.calls.length, 2);
});

test('EnumDevices refuses a null callback rather than running nothing', async()=>{
    const f = fixture();
    assert.equal(await f.bridge.callAsync(f.root, 'EnumDevices', [0, 0, 0, 0]),
        DIERR_INVALIDPARAM);
    assert.equal(f.calls.length, 0);
});

test('the libraries export the entry points a program links against', ()=>{
    const f = fixture();
    assert.equal(argBytesOf(f.dinput.libraries['DINPUT.dll'].DirectInputCreateA), 16);
    assert.equal(argBytesOf(f.dinput.libraries['DINPUT.dll'].DirectInputCreateEx), 20);
    assert.equal(argBytesOf(f.dinput.libraries['DINPUT8.dll'].DirectInput8Create), 20);
    for (const table of Object.values(f.dinput.libraries))
    {
        for (const [name, entry] of Object.entries(table))
        {
            assert.equal(argBytesOf(entry) % 4, 0, `${name} is not a whole number of slots`);
        }
    }
});

test('DirectInput8Create hands back the interface the caller asked for', ()=>{
    const f = fixture();
    writeGuid(f.memory, AT.iid, IID_IDirectInput8A);
    assert.equal(f.dinput.libraries['DINPUT8.dll']
        .DirectInput8Create.handler([INSTANCE, 0x0800, AT.iid, AT.out, 0]), DI_OK);
    const pointer = f.memory.u32(AT.out);
    assert.equal(f.bridge.recordAt(pointer).id, IID_IDirectInput8A);
    assert.equal(f.bridge.methodsOf(pointer).length, 3 + IDIRECTINPUT8_SLOTS.length);
});

test('DirectInput8Create with an interface it has not answers E_NOINTERFACE', ()=>{
    const f = fixture();
    writeGuid(f.memory, AT.iid, '{11111111-2222-3333-4444-555555555555}');
    assert.equal(f.dinput.libraries['DINPUT8.dll']
        .DirectInput8Create.handler([INSTANCE, 0x0800, AT.iid, AT.out, 0]), 0x80004002 | 0);
    assert.equal(f.memory.u32(AT.out), 0);
});

test('the entry points refuse to write through a null', ()=>{
    const f = fixture();
    assert.equal(f.dinput.libraries['DINPUT.dll']
        .DirectInputCreateA.handler([INSTANCE, 0x0700, 0, 0]), E_POINTER);
});

test('the publisher keeps one adapter per object and can find it again', ()=>{
    let next = 0x9000;
    const publisher = createPublisher({ publishInterface: ()=>{
        next += 4;
        return next;
    } });
    const object = { addRef: ()=>1, release: ()=>0 };
    const interfaces = [describe(IID_IDirectInputA, IDIRECTINPUT_SLOTS)];
    const pointer = publisher.publish(object, interfaces, IID_IDirectInputA);
    assert.equal(publisher.objectAt(pointer), object);
    assert.equal(publisher.objectAt(0), null);
});

/**
 * The seam behind the bridge's own vtable publisher, over the same flat memory
 * and called by slot number -- which is the one path a guest actually takes.
 *
 * The fixture above stands in for the bridge and can therefore disagree with
 * it. This cannot: the publisher is the real one, so where a method's arguments
 * land is decided by the code that decides it in a running program.
 */
function guestMachine(){
    const memory = guestMemory();
    /** @type {Map<number, any>} */
    const traps = new Map();
    let nextTrap = 1;
    let heapNext = 0x8000;
    const vtables = createVtables({
        memory: withPointers({
            /** @param {number} at @param {number} length */
            readBytes: (at, length)=>memory.bytes.slice(at, at + length),
            /** @param {number} at @param {Uint8Array} value */
            writeBytes: (at, value)=>memory.bytes.set(value, at),
            /** @param {number} at */
            readU32: at=>memory.u32(at),
            /** @param {number} at @param {number} value */
            writeU32: (at, value)=>memory.setU32(at, value),
        }),
        /** @param {string} name @param {any} fn */
        register: (name, fn)=>{
            const trap = nextTrap++;
            traps.set(trap, fn);
            return trap;
        },
        heap: {
            /** @param {number} size */
            allocate: size=>{
                const at = heapNext;
                heapNext += size + 16 & ~15;
                return at;
            },
        },
    });

    const dinput = createDirectInput({
        guest: withPointers(memory).guest,
        now: ()=>5000,
        publishInterface: (object, id)=>vtables.publish(object, id),
    });

    return {
        memory,
        dinput,
        /**
         * A call as the guest makes it: the interface pointer is pushed like
         * any other argument, and the publisher is what decides it is not one.
         *
         * @param {number} pointer @param {number} index @param {number[]} args
         */
        call(pointer, index, args = []){
            const entry = traps.get(memory.u32(memory.u32(pointer) + index * 4));
            assert.ok(entry, `slot ${index} has an implementation`);
            return entry.handler([pointer, ...args]) | 0;
        },
    };
}

/** @param {readonly string[]} slots @param {string} name */
const slotOf = (slots, name)=>{
    const index = slots.findIndex(sig=>partsOf(sig).name === name);
    assert.ok(index >= 0, `${name} is a slot`);
    return 3 + index;
};

test('a method reaches the arguments the guest pushed, at the offsets it pushed them', ()=>{
    const g = guestMachine();
    assert.equal(g.dinput.libraries['DINPUT.dll']
        .DirectInputCreateA.handler([INSTANCE, 0x0700, AT.out, 0]), DI_OK);
    const root = g.memory.u32(AT.out);
    assert.notEqual(root, 0);

    writeGuid(g.memory, AT.guid, GUID_SysKeyboard);
    assert.equal(g.call(root, slotOf(IDIRECTINPUT_SLOTS, 'CreateDevice'),
        [AT.guid, AT.out, 0]), DI_OK);
    const device = g.memory.u32(AT.out);
    assert.notEqual(device, 0);

    // SetDataFormat takes one argument, and reading the slot above it would
    // find nothing a program ever pushed there.
    assert.equal(g.call(device, slotOf(IDIRECTINPUTDEVICE_SLOTS, 'SetDataFormat'),
        [dataFormat(g.memory, 256)]), DI_OK);
    assert.equal(g.call(device, slotOf(IDIRECTINPUTDEVICE_SLOTS, 'Acquire')), DI_OK);

    // GetDeviceState(size, data): two adjacent arguments, so reading them one
    // late takes the pointer for the size and refuses every call.
    g.dinput.post({ kind: 'key', code: DIK_A, down: true });
    assert.equal(g.call(device, slotOf(IDIRECTINPUTDEVICE_SLOTS, 'GetDeviceState'),
        [256, AT.state]), DI_OK);
    assert.equal(g.memory.bytes[AT.state + DIK_A], KEY_DOWN);
});

test('a device made by IDirectInput8 answers Poll from its own slot', ()=>{
    const g = guestMachine();
    writeGuid(g.memory, AT.iid, IID_IDirectInput8A);
    assert.equal(g.dinput.libraries['DINPUT8.dll']
        .DirectInput8Create.handler([INSTANCE, 0x0800, AT.iid, AT.out, 0]), DI_OK);
    const root = g.memory.u32(AT.out);
    writeGuid(g.memory, AT.guid, GUID_SysMouse);
    assert.equal(g.call(root, slotOf(IDIRECTINPUT8_SLOTS, 'CreateDevice'),
        [AT.guid, AT.out, 0]), DI_OK);
    const device = g.memory.u32(AT.out);
    assert.equal(g.call(device, slotOf(IDIRECTINPUTDEVICE8_SLOTS, 'SetDataFormat'),
        [dataFormat(g.memory, 16)]), DI_OK);
    assert.equal(g.call(device, slotOf(IDIRECTINPUTDEVICE8_SLOTS, 'Acquire')), DI_OK);
    // Slot 25, ten past the end of an IDirectInputDevice's table: a program
    // holding what IDirectInput8 promised calls it without asking for it.
    assert.equal(slotOf(IDIRECTINPUTDEVICE8_SLOTS, 'Poll'), 25);
    assert.equal(g.call(device, 25), DI_NOEFFECT);
});

test('QueryInterface finds each device generation by the IID the header defines', ()=>{
    const g = guestMachine();
    assert.equal(g.dinput.libraries['DINPUT.dll']
        .DirectInputCreateA.handler([INSTANCE, 0x0500, AT.out, 0]), DI_OK);
    const root = g.memory.u32(AT.out);
    writeGuid(g.memory, AT.guid, GUID_SysMouse);
    assert.equal(g.call(root, slotOf(IDIRECTINPUT_SLOTS, 'CreateDevice'),
        [AT.guid, AT.out, 0]), DI_OK);
    const device = g.memory.u32(AT.out);
    assert.equal(g.call(device, slotOf(IDIRECTINPUTDEVICE_SLOTS, 'SetDataFormat'),
        [dataFormat(g.memory, 16)]), DI_OK);
    assert.equal(g.call(device, slotOf(IDIRECTINPUTDEVICE_SLOTS, 'Acquire')), DI_OK);
    // dinput.h:45-52, spelled out rather than taken from the module under test.
    const header = [
        ['{5944E680-C92E-11CF-BFC7-444553540000}', IDIRECTINPUTDEVICE_SLOTS],
        ['{5944E681-C92E-11CF-BFC7-444553540000}', IDIRECTINPUTDEVICE_SLOTS],
        ['{5944E682-C92E-11CF-BFC7-444553540000}', IDIRECTINPUTDEVICE2_SLOTS],
        ['{5944E683-C92E-11CF-BFC7-444553540000}', IDIRECTINPUTDEVICE2_SLOTS],
        ['{57D7C6BC-2356-11D3-8E9D-00C04F6844AE}', IDIRECTINPUTDEVICE7_SLOTS],
        ['{57D7C6BD-2356-11D3-8E9D-00C04F6844AE}', IDIRECTINPUTDEVICE7_SLOTS],
        ['{54D41080-DC15-4833-A41B-748F73A38179}', IDIRECTINPUTDEVICE8_SLOTS],
        ['{54D41081-DC15-4833-A41B-748F73A38179}', IDIRECTINPUTDEVICE8_SLOTS],
    ];
    for (const [iid, slots] of /** @type {[string, readonly string[]][]} */ (header))
    {
        writeGuid(g.memory, AT.iid, iid);
        g.memory.setU32(AT.state, 0);
        if (slots === IDIRECTINPUTDEVICE8_SLOTS)
        {
            assert.equal(g.call(device, 0, [AT.iid, AT.state]), 0x80004002 | 0,
                `a root of 0x500 makes no ${iid}`);
            continue;
        }
        assert.equal(g.call(device, 0, [AT.iid, AT.state]), 0, `QueryInterface ${iid}`);
        const asked = g.memory.u32(AT.state);
        assert.notEqual(asked, 0, iid);
        // The table behind the answer is the one that IID names, down to its
        // last slot, which the generation before it does not have: Initialize
        // for the first, which refuses a null GUID, and an effect call after.
        assert.equal(g.call(asked, 3 + slots.length - 1),
            slots === IDIRECTINPUTDEVICE_SLOTS ? 0x80004003 | 0 : DIERR_UNSUPPORTED, iid);
        if (slots !== IDIRECTINPUTDEVICE_SLOTS)
        {
            assert.equal(g.call(asked, slotOf(slots, 'Poll')), DI_OK, iid);
        }
    }
});

test('a device whose last reference goes is gone through every generation asked for', ()=>{
    // The pointer CreateDevice answered is released first, while the one a
    // QueryInterface answered still holds the device; once that goes too,
    // neither may reach the released device.
    const g = guestMachine();
    assert.equal(g.dinput.libraries['DINPUT.dll']
        .DirectInputCreateA.handler([INSTANCE, 0x0500, AT.out, 0]), DI_OK);
    const root = g.memory.u32(AT.out);
    writeGuid(g.memory, AT.guid, GUID_SysMouse);
    assert.equal(g.call(root, slotOf(IDIRECTINPUT_SLOTS, 'CreateDevice'),
        [AT.guid, AT.out, 0]), DI_OK);
    const device = g.memory.u32(AT.out);
    writeGuid(g.memory, AT.iid, '{5944E682-C92E-11CF-BFC7-444553540000}');
    assert.equal(g.call(device, 0, [AT.iid, AT.state]), 0);
    const second = g.memory.u32(AT.state);

    assert.equal(g.call(device, 2), 1);
    assert.equal(g.call(second, slotOf(IDIRECTINPUTDEVICE2_SLOTS, 'SetDataFormat'),
        [dataFormat(g.memory, 16)]), DI_OK, 'the device lives while the second is held');
    assert.equal(g.call(second, 2), 0);
    assert.equal(g.call(device, slotOf(IDIRECTINPUTDEVICE_SLOTS, 'Acquire')), E_POINTER);
    assert.equal(g.call(second, slotOf(IDIRECTINPUTDEVICE2_SLOTS, 'Acquire')), E_POINTER);
});

test('the DirectInput object counts its references, one count for every interface', ()=>{
    // Wine's dinput.c test_QueryInterface: each interface asked for is one
    // more reference, released back to one, and the last Release answers
    // zero; after it the object is gone through every pointer it had.
    const g = guestMachine();
    assert.equal(g.dinput.libraries['DINPUT.dll']
        .DirectInputCreateA.handler([INSTANCE, 0x0700, AT.out, 0]), DI_OK);
    const root = g.memory.u32(AT.out);
    const [ADDREF, RELEASE] = [1, 2];
    writeGuid(g.memory, AT.iid, '{00000000-0000-0000-C000-000000000046}');
    assert.equal(g.call(root, 0, [AT.iid, AT.state]), 0);
    const unknown = g.memory.u32(AT.state);
    assert.equal(g.call(unknown, RELEASE), 1);
    writeGuid(g.memory, AT.iid, '{5944E662-AA8A-11CF-BFC7-444553540000}');
    assert.equal(g.call(root, 0, [AT.iid, AT.state]), 0, 'IDirectInput2A');
    const second = g.memory.u32(AT.state);
    assert.equal(g.call(second, ADDREF), 3);
    assert.equal(g.call(second, RELEASE), 2);
    assert.equal(g.call(second, RELEASE), 1);

    assert.equal(g.call(root, RELEASE), 0);
    assert.equal(g.call(root, ADDREF), 0);
    assert.equal(g.call(second, ADDREF), 0);
    assert.equal(g.call(unknown, ADDREF), 0);
});

test('a device goes on working after the DirectInput object that made it is released', ()=>{
    // Wine's device8.c test_sys_keyboard_action_format: the object's last
    // Release answers zero while a device it made is still held, and the
    // device still answers.
    const g = guestMachine();
    writeGuid(g.memory, AT.iid, IID_IDirectInput8A);
    assert.equal(g.dinput.libraries['DINPUT8.dll']
        .DirectInput8Create.handler([INSTANCE, 0x0800, AT.iid, AT.out, 0]), DI_OK);
    const root = g.memory.u32(AT.out);
    writeGuid(g.memory, AT.guid, GUID_SysKeyboard);
    assert.equal(g.call(root, slotOf(IDIRECTINPUT8_SLOTS, 'CreateDevice'),
        [AT.guid, AT.out, 0]), DI_OK);
    const device = g.memory.u32(AT.out);

    assert.equal(g.call(root, 2), 0, 'the device takes no reference the program sees');
    assert.equal(g.call(device, slotOf(IDIRECTINPUTDEVICE8_SLOTS, 'SetDataFormat'),
        [dataFormat(g.memory, 256)]), DI_OK);
    assert.equal(g.call(device, slotOf(IDIRECTINPUTDEVICE8_SLOTS, 'Acquire')), DI_OK);
    assert.equal(g.call(device, 2), 0);
});

test('a pointer the bridge let go of names no device any more', ()=>{
    // Its words go back to the heap: a pointer handed to SetCooperativeLevel
    // or kept by a program past its Release must not find the released device.
    const g = guestMachine();
    assert.equal(g.dinput.libraries['DINPUT.dll']
        .DirectInputCreateA.handler([INSTANCE, 0x0500, AT.out, 0]), DI_OK);
    const root = g.memory.u32(AT.out);
    writeGuid(g.memory, AT.guid, GUID_SysMouse);
    assert.equal(g.call(root, slotOf(IDIRECTINPUT_SLOTS, 'CreateDevice'),
        [AT.guid, AT.out, 0]), DI_OK);
    const device = g.memory.u32(AT.out);
    writeGuid(g.memory, AT.iid, '{5944E682-C92E-11CF-BFC7-444553540000}');
    assert.equal(g.call(device, 0, [AT.iid, AT.state]), 0);
    const second = g.memory.u32(AT.state);
    const { publisher } = g.dinput;

    const held = publisher.objectAt(device);
    assert.notEqual(held, null);
    assert.equal(g.call(device, 2), 1);
    assert.equal(publisher.objectAt(device), held, 'still held, through the second');
    assert.equal(g.call(second, 2), 0);
    assert.equal(publisher.objectAt(device), null);
    assert.equal(g.call(root, 2), 0);
    assert.equal(publisher.objectAt(root), null);
});

test('diagnostics report what a run actually did', ()=>{
    const f = keyboard();
    setBufferSize(f, f.device, 8);
    f.dinput.post({ kind: 'key', code: DIK_A, down: true });
    const report = f.dinput.diagnostics();
    assert.equal(report.devices.length, 1);
    assert.deepEqual(report.devices[0],
        { guid: GUID_SysKeyboard, kind: 'keyboard', acquired: true, buffered: 8, queued: 1 });
});

test('DirectInput refuses a creation as Windows does: pointer, interface, module, version', ()=>{
    // Wine's dinput.c test_DirectInputCreate, test_DirectInputCreateEx and
    // test_DirectInput8Create.
    const f = fixture();
    const legacy = f.dinput.libraries['DINPUT.dll'];
    const eight = f.dinput.libraries['DINPUT8.dll'].DirectInput8Create;
    const IID_IUnknown = '{00000000-0000-0000-C000-000000000046}';
    /** @param {() => number} call @param {number} expected @param {number} [left] */
    const refused = (call, expected, left = 0)=>{
        f.memory.setU32(AT.out, 0xdeadbeef);
        assert.equal(call(), expected);
        assert.equal(f.memory.u32(AT.out), left >>> 0, 'what the pointer was left as');
    };
    const createA = (/** @type {number} */ instance, /** @type {number} */ version)=>
        legacy.DirectInputCreateA.handler([instance, version, AT.out, 0]);
    assert.equal(legacy.DirectInputCreateA.handler([0, 0, 0, 0]), E_POINTER);
    refused(()=>createA(0, 0x700), DIERR_INVALIDPARAM);
    refused(()=>createA(INSTANCE, 0), 0x80070015 | 0, 0);
    refused(()=>createA(INSTANCE, 0x6ff), 0x80070481 | 0);
    refused(()=>createA(INSTANCE, 0x701), 0x8007047e | 0);
    assert.equal(createA(0, 0x300), DI_OK, 'the first DirectInput needed no module');
    assert.equal(createA(INSTANCE, 0x61a), DI_OK);
    refused(()=>legacy.DirectInputCreateA.handler([INSTANCE, 0x700, AT.out, 0x5000]), DI_OK);

    writeGuid(f.memory, AT.iid, IID_IUnknown);
    refused(()=>legacy.DirectInputCreateEx.handler([INSTANCE, 0x700, AT.iid, AT.out, 0]),
        0x80004002 | 0, 0xdeadbeef);
    assert.equal(legacy.DirectInputCreateEx.handler([INSTANCE, 0x700, AT.iid, 0, 0]),
        0x80004002 | 0, 'the interface is looked at before the pointer');
    writeGuid(f.memory, AT.iid, IID_IDirectInput7A);
    refused(()=>legacy.DirectInputCreateEx.handler([INSTANCE, 0x800, AT.iid, AT.out, 0]),
        0x8007047e | 0);

    refused(()=>eight.handler([INSTANCE, 0x800, AT.iid, AT.out, 0]), 0x80004002 | 0);
    writeGuid(f.memory, AT.iid, IID_IDirectInput8A);
    refused(()=>eight.handler([INSTANCE, 0x7ff, AT.iid, AT.out, 0]), 0x80070481 | 0);
    refused(()=>eight.handler([INSTANCE, 0x801, AT.iid, AT.out, 0]), 0x8007047e | 0);
    refused(()=>eight.handler([0, 0x800, AT.iid, AT.out, 0]), DIERR_INVALIDPARAM);
    assert.equal(eight.handler([INSTANCE, 0x800, AT.iid, AT.out, 0]), DI_OK);
    assert.notEqual(f.memory.u32(AT.out), 0);
});

test('a DirectInput before 8 is one pointer per width, the wide one its IUnknown', ()=>{
    // Wine's dinput.c test_QueryInterface: IDirectInput2A and 7A are the
    // IDirectInputA pointer, the wide ones and IUnknown another; no
    // generation of the other family is there to be asked for.
    const g = guestMachine();
    assert.equal(g.dinput.libraries['DINPUT.dll']
        .DirectInputCreateA.handler([INSTANCE, 0x0700, AT.out, 0]), DI_OK);
    const root = g.memory.u32(AT.out);
    /** @param {number} pointer @param {string} iid */
    const query = (pointer, iid)=>{
        writeGuid(g.memory, AT.iid, iid);
        g.memory.setU32(AT.state, 0xdeadbeef);
        const result = g.call(pointer, 0, [AT.iid, AT.state]);
        return { result, pointer: g.memory.u32(AT.state) };
    };
    for (const iid of [IID_IDirectInput2A, IID_IDirectInput7A])
    {
        assert.deepEqual(query(root, iid), { result: 0, pointer: root }, iid);
    }
    const unknown = query(root, '{00000000-0000-0000-C000-000000000046}').pointer;
    assert.notEqual(unknown, root);
    for (const iid of [IID_IDirectInputW, IID_IDirectInput2W, IID_IDirectInput7W])
    {
        assert.deepEqual(query(root, iid), { result: 0, pointer: unknown }, iid);
    }
    assert.deepEqual(query(root, IID_IDirectInput8A), { result: 0x80004002 | 0, pointer: 0 });
    // The shared table is the longest generation's, so the last slot is there.
    assert.equal(g.call(root, 3 + IDIRECTINPUT7_SLOTS.length - 1, [0, 0, 0, 0]),
        DIERR_INVALIDPARAM, 'CreateDeviceEx is reached through the IDirectInputA pointer');

    g.dinput.libraries['DINPUT8.dll'].DirectInput8Create.handler(
        [INSTANCE, 0x800, (writeGuid(g.memory, AT.iid, IID_IDirectInput8A), AT.iid), AT.out, 0]);
    assert.deepEqual(query(g.memory.u32(AT.out), IID_IDirectInput7A),
        { result: 0x80004002 | 0, pointer: 0 }, 'nor an earlier generation from an 8');
});

test('the root checks what it is handed before it looks for a device', ()=>{
    const f = fixture({ windows: { 0x100: 'top' } });
    const call = (/** @type {string} */ name, /** @type {number[]} */ args)=>
        f.bridge.call(f.root, name, args);
    f.memory.setU32(AT.out, 0xdeadbeef);
    assert.equal(call('CreateDevice', [0, AT.out, 0]), E_POINTER);
    assert.equal(f.memory.u32(AT.out), 0);
    assert.equal(call('CreateDevice', [AT.guid, 0, 0]), E_POINTER);
    assert.equal(call('GetDeviceStatus', [0]), E_POINTER);
    writeGuid(f.memory, AT.guid, '{11111111-2222-3333-4444-555555555555}');
    assert.equal(call('GetDeviceStatus', [AT.guid]), 0x80040154 | 0, 'DIERR_DEVICENOTREG');
    writeGuid(f.memory, AT.guid, GUID_SysMouse);
    assert.equal(call('GetDeviceStatus', [AT.guid]), DI_OK);

    assert.equal(call('RunControlPanel', [0, 0]), DI_OK);
    assert.equal(call('RunControlPanel', [0, 0xffffffff]), DIERR_INVALIDPARAM);
    assert.equal(call('RunControlPanel', [0xdeadbeef, 0]), 0x80070006 | 0, 'E_HANDLE');
    assert.equal(call('RunControlPanel', [0x100, 0]), DI_OK);

    assert.equal(call('Initialize', [0, 0]), DIERR_INVALIDPARAM);
    assert.equal(call('Initialize', [INSTANCE, 0]), 0x80070015 | 0);
    assert.equal(call('Initialize', [INSTANCE, 0x6ff]), 0x80070481 | 0);
    assert.equal(call('Initialize', [INSTANCE, 0x701]), 0x8007047e | 0);
    assert.equal(call('Initialize', [INSTANCE, 0x500]), DI_OK);

    assert.equal(call('EnumDevices', [0xdeadbeef, 0x7000, 0, 0]), DIERR_INVALIDPARAM);
    assert.equal(call('EnumDevices', [0, 0x7000, 0, 0xffffffff]), DIERR_INVALIDPARAM);
});

test('a device released to nothing is gone, and CreateDevice makes another', async()=>{
    // Wine's device8.c releases the device CreateDevice answered for one GUID
    // and creates it again for another naming the same device.
    const g = guestMachine();
    assert.equal(g.dinput.libraries['DINPUT.dll']
        .DirectInputCreateA.handler([INSTANCE, 0x0700, AT.out, 0]), DI_OK);
    const root = g.memory.u32(AT.out);
    writeGuid(g.memory, AT.guid, GUID_SysMouse);
    const create = ()=>{
        assert.equal(g.call(root, slotOf(IDIRECTINPUT_SLOTS, 'CreateDevice'),
            [AT.guid, AT.out, 0]), DI_OK);
        return g.memory.u32(AT.out);
    };
    const first = create();
    assert.equal(g.call(first, 2), 0);
    const second = create();
    assert.equal(g.call(second, slotOf(IDIRECTINPUTDEVICE_SLOTS, 'SetDataFormat'),
        [dataFormat(g.memory, 16)]), DI_OK, 'the new device answers');
    const third = create();
    assert.notEqual(third, second, 'one still held is not handed out again');
    assert.equal(g.call(third, 2), 0, 'each with one reference');
    assert.equal(g.call(second, 2), 0);
});

/** DIKEYBOARD_UP, DIMOUSE_BUTTON0 and a driving genre's steering axis. */
const DIKEYBOARD_UP = 0x810004c8;
const DIMOUSE_BUTTON0 = 0x8200040c;
const DIAXIS_DRIVINGR_STEER = 0x01008a01;
const ACTIONS = 0x6000;
const ACTION_FORMAT = 0x6800;

/**
 * A DIACTIONFORMATA over DIACTIONAs, one per semantic, each carrying its
 * index plus 0x1000 as its application data.
 *
 * @param {any} memory @param {number[]} semantics @param {number} [bufferSize]
 */
function actionFormat(memory, semantics, bufferSize = 16){
    memory.bytes.fill(0, ACTION_FORMAT, ACTION_FORMAT + 0x148);
    memory.setU32(ACTION_FORMAT, 0x148);
    memory.setU32(ACTION_FORMAT + 4, 40);
    memory.setU32(ACTION_FORMAT + 8, semantics.length * 4);
    memory.setU32(ACTION_FORMAT + 12, semantics.length);
    memory.setU32(ACTION_FORMAT + 16, ACTIONS);
    memory.setU32(ACTION_FORMAT + 20, 0x12345678); // guidActionMap, which may not be null
    memory.setU32(ACTION_FORMAT + 36, 0x01000000);
    memory.setU32(ACTION_FORMAT + 40, bufferSize);
    semantics.forEach((semantic, index)=>{
        const at = ACTIONS + index * 40;
        memory.bytes.fill(0, at, at + 40);
        memory.setU32(at, 0x1000 + index);
        memory.setU32(at + 4, semantic);
    });
    return ACTION_FORMAT;
}

/** @param {any} memory @param {number} index */
const actionAt = (memory, index)=>({
    guid: readGuid(viewOf(memory),
        ACTIONS + index * 40 + 16),
    objId: memory.u32(ACTIONS + index * 40 + 32),
    how: memory.u32(ACTIONS + index * 40 + 36),
});

test('EnumDevicesBySemantics offers the keyboard and the mouse, each a device to keep', async()=>{
    const f = fixture();
    const root8 = directInput8(f, false);
    const format = actionFormat(f.memory, [DIKEYBOARD_UP, DIMOUSE_BUTTON0, DIAXIS_DRIVINGR_STEER]);
    assert.equal(await f.bridge.callAsync(root8, 'EnumDevicesBySemantics',
        [0, format, 0x7777, 0x9999, 0]), DI_OK);
    assert.equal(f.calls.length, 2);
    const offered = f.calls.map((_, index)=>readGuid(viewOf(f.memory),
        shown(f, index) + DIDEVICEINSTANCE.guidInstance));
    assert.deepEqual(offered, [GUID_SysKeyboard, GUID_SysMouse]);
    for (const [index, call] of f.calls.entries())
    {
        assert.equal(call.entry, 0x7777);
        assert.notEqual(call.args[1], 0, 'a device the callback may keep');
        assert.equal(call.args[2] & 1, 1, 'mapped in priority 1');
        assert.equal(call.args[3], 1 - index, 'how many come after it');
        assert.equal(call.args[4], 0x9999);
    }
});

test('EnumDevicesBySemantics offers a user\'s own devices, or those nobody has', async()=>{
    // Wine's dinput.c test_EnumDevicesBySemantics.
    const f = fixture();
    const root8 = directInput8(f, false);
    const format = actionFormat(f.memory, [DIKEYBOARD_UP, DIMOUSE_BUTTON0]);
    const NAME = 0x6000;
    f.memory.writeMemory(NAME, new TextEncoder().encode('Ninja Brian\0'));
    const offered = async(/** @type {number} */ user, /** @type {number} */ flags)=>{
        f.calls.length = 0;
        assert.equal(await f.bridge.callAsync(root8, 'EnumDevicesBySemantics',
            [user, format, 0x7777, 0, flags]), DI_OK);
        return f.calls.length;
    };
    const THISUSER = 0x10;
    const AVAILABLE = 0x1000;
    assert.equal(await offered(0, THISUSER), 0, 'nobody\'s yet');
    assert.equal(await offered(0, AVAILABLE), 2);
    const keys = device8(f, GUID_SysKeyboard, false);
    assert.equal(f.bridge.call(keys, 'SetActionMap', [format, NAME, 0]), DI_OK);
    assert.equal(await offered(NAME, THISUSER), 1, 'the keyboard is Ninja Brian\'s');
    assert.equal(await offered(0, THISUSER), 1, 'and any user\'s, when none is named');
    assert.equal(await offered(NAME, THISUSER | AVAILABLE), 2);
    assert.equal(await offered(0, AVAILABLE), 1, 'the mouse alone is nobody\'s');
    assert.equal(await offered(0, 0), 2);
    f.memory.setU32(format + 20, 0);
    assert.equal(f.bridge.call(root8, 'EnumDevicesBySemantics', [0, format, 0x7777, 0, 0]),
        DIERR_INVALIDPARAM, 'a null action map GUID');
});

test('BuildActionMap maps the semantics of the device itself and leaves the rest', ()=>{
    const f = fixture();
    const keys = device8(f, GUID_SysKeyboard, false);
    const pointer = device8(f, GUID_SysMouse, false);
    const format = actionFormat(f.memory, [DIKEYBOARD_UP, DIMOUSE_BUTTON0, DIAXIS_DRIVINGR_STEER]);
    assert.equal(f.bridge.call(keys, 'BuildActionMap', [format, 0, 0]), DI_OK);
    assert.deepEqual(actionAt(f.memory, 0),
        { guid: GUID_SysKeyboard, objId: 0x04 | 0xc8 << 8, how: 0x20 });
    assert.equal(actionAt(f.memory, 1).how, 0, 'the mouse\'s semantic is not the keyboard\'s');
    assert.equal(f.bridge.call(pointer, 'BuildActionMap', [format, 0, 0]), DI_OK);
    assert.deepEqual(actionAt(f.memory, 1),
        { guid: GUID_SysMouse, objId: 0x04 | 3 << 8, how: 0x20 });
    assert.equal(actionAt(f.memory, 2).how, 0, 'a genre semantic maps to neither');
    assert.equal(actionAt(f.memory, 0).guid, GUID_SysKeyboard, 'nor takes the keyboard\'s');
    const genre = actionFormat(f.memory, [DIAXIS_DRIVINGR_STEER]);
    assert.equal(f.bridge.call(keys, 'BuildActionMap', [genre, 0, 0]), DI_NOEFFECT);
    assert.equal(f.bridge.call(keys, 'BuildActionMap', [0, 0, 0]), DIERR_INVALIDPARAM);
});

test('SetActionMap: an event comes back at its action\'s place with its application data', ()=>{
    const f = fixture();
    const keys = device8(f, GUID_SysKeyboard, false);
    const format = actionFormat(f.memory, [DIMOUSE_BUTTON0, DIKEYBOARD_UP], 8);
    assert.equal(f.bridge.call(keys, 'BuildActionMap', [format, 0, 0]), DI_OK);
    assert.equal(f.bridge.call(keys, 'SetActionMap', [format, 0, 0]), DI_OK);
    assert.equal(f.bridge.call(keys, 'Acquire', []), DI_OK);
    assert.equal(f.bridge.call(keys, 'SetActionMap', [format, 0, 0]), DIERR_ACQUIRED);
    f.dinput.post({ kind: 'key', code: 0xc8, down: true });
    f.dinput.post({ kind: 'key', code: DIK_A, down: true });
    f.memory.setU32(AT.count, 10);
    assert.equal(f.bridge.call(keys, 'GetDeviceData',
        [DIDEVICEOBJECTDATA.SIZE_DX8, AT.data, AT.count, 0]), DI_OK);
    assert.equal(f.memory.u32(AT.count), 1, 'a key no action names is not reported');
    assert.equal(f.memory.u32(AT.data + DIDEVICEOBJECTDATA.dwOfs), 4, 'action 1, a dword each');
    assert.equal(f.memory.u32(AT.data + DIDEVICEOBJECTDATA.dwData), KEY_DOWN);
    assert.equal(f.memory.u32(AT.data + DIDEVICEOBJECTDATA.uAppData), 0x1001);
    // The state is laid out the same way: a dword per action.
    assert.equal(f.bridge.call(keys, 'GetDeviceState', [8, AT.state]), DI_OK);
    assert.equal(f.memory.bytes[AT.state + 4], KEY_DOWN);
});

test('the root answers a null interface id with E_POINTER and leaves the pointer alone', ()=>{
    // Wine's dinput.c test_QueryInterface; DirectDraw answers it otherwise.
    const g = guestMachine();
    assert.equal(g.dinput.libraries['DINPUT.dll']
        .DirectInputCreateA.handler([INSTANCE, 0x0700, AT.out, 0]), DI_OK);
    const root = g.memory.u32(AT.out);
    g.memory.setU32(AT.state, 0xdeadbeef);
    assert.equal(g.call(root, 0, [0, AT.state]), 0x80004003 | 0);
    assert.equal(g.memory.u32(AT.state), 0xdeadbeef);
});

test('IDirectInput8 also answers as IDirectInputJoyConfig8, which creation does not', ()=>{
    const g = guestMachine();
    const JOYCONFIG8 = '{EB0D7DFA-1990-4F27-B4D6-EDF2EEC4A44C}';
    writeGuid(g.memory, AT.iid, JOYCONFIG8);
    assert.equal(g.dinput.libraries['DINPUT8.dll']
        .DirectInput8Create.handler([INSTANCE, 0x0800, AT.iid, AT.out, 0]), 0x80004002 | 0);
    writeGuid(g.memory, AT.iid, IID_IDirectInput8A);
    assert.equal(g.dinput.libraries['DINPUT8.dll']
        .DirectInput8Create.handler([INSTANCE, 0x0800, AT.iid, AT.out, 0]), DI_OK);
    const root = g.memory.u32(AT.out);
    writeGuid(g.memory, AT.iid, JOYCONFIG8);
    assert.equal(g.call(root, 0, [AT.iid, AT.state]), 0);
    assert.notEqual(g.memory.u32(AT.state), 0);
});

test('an emulated device is a device of its own, and Initialize makes one into it', ()=>{
    const f = fixture();
    const GUID_SysMouseEm = '{6F1D2B80-D5A0-11CF-BFC7-444553540000}';
    const GUID_SysKeyboardEm2 = '{6F1D2B83-D5A0-11CF-BFC7-444553540000}';
    const mouseEm = createDevice(f, GUID_SysMouseEm);
    const keyboardEm2 = createDevice(f, GUID_SysKeyboardEm2);
    assert.notEqual(mouseEm, keyboardEm2);
    f.memory.setU32(AT.caps, DIDEVICEINSTANCE.SIZE_A);
    assert.equal(f.bridge.call(mouseEm, 'GetDeviceInfo', [AT.caps]), DI_OK);
    assert.equal(readGuid(viewOf(f.memory),
        AT.caps + DIDEVICEINSTANCE.guidInstance), GUID_SysMouseEm);

    const plain = createDevice(f, GUID_SysMouse);
    writeGuid(f.memory, AT.guid, GUID_SysMouseEm);
    assert.equal(f.bridge.call(plain, 'Initialize', [INSTANCE, 0x0700, AT.guid]), DI_OK);
    assert.equal(f.bridge.call(plain, 'GetDeviceInfo', [AT.caps]), DI_OK);
    assert.equal(readGuid(viewOf(f.memory),
        AT.caps + DIDEVICEINSTANCE.guidInstance), GUID_SysMouseEm);
    writeGuid(f.memory, AT.guid, GUID_SysKeyboardEm2);
    assert.equal(f.bridge.call(plain, 'Initialize', [INSTANCE, 0x0700, AT.guid]),
        0x80040154 | 0, 'a keyboard is not a mouse');
});

test('a mouse\'s properties are answered as Windows answers them', ()=>{
    // Wine's device8.c test_mouse_info.
    const f = fixture();
    const device = device8(f, GUID_SysMouse, false);
    /** @param {number} property @param {number} size @param {number} how @param {number} which */
    const ask = (property, size, how, which)=>{
        f.memory.setU32(AT.property, size);
        f.memory.setU32(AT.property + 4, 16);
        f.memory.setU32(AT.property + 8, which);
        f.memory.setU32(AT.property + 12, how);
        return f.bridge.call(device, 'GetProperty', [property, AT.property]);
    };
    assert.equal(ask(3, 20, 1, 0), DIERR_NOTFOUND, 'by offset, with no format set');
    assert.equal(ask(7, 20, 0, 0), DI_OK, 'FFGAIN');
    assert.equal(f.memory.u32(AT.property + 16), 10000);
    assert.equal(ask(11, 20, 0, 0), DIERR_INVALIDPARAM, 'CALIBRATION through a DIPROPDWORD');
    assert.equal(ask(25, 536, 0, 0), DI_NOEFFECT, 'USERNAME, of 8');
    assert.equal(ask(23, 20, 0, 0), DIERR_INVALIDPARAM, 'SCANCODE of the whole device');
    assert.equal(f.bridge.call(device, 'SetDataFormat', [dataFormat(f.memory, 20)]), DI_OK);
    assert.equal(ask(3, 20, 1, 0), DI_OK, 'GRANULARITY of X');
    assert.equal(f.memory.u32(AT.property + 16), 1);
    assert.equal(ask(3, 20, 1, 8), DI_OK, 'and of the wheel');
    assert.equal(f.memory.u32(AT.property + 16), 120);
    assert.equal(ask(4, 24, 2, 0x00000101), DI_OK, 'RANGE of Y by id');
    assert.equal(f.memory.u32(AT.property + 16), 0x80000000);
    assert.equal(f.memory.u32(AT.property + 20), 0x7fffffff);
    assert.equal(ask(5, 20, 1, 0), DIERR_UNSUPPORTED, 'no dead zone');
    assert.equal(ask(3, 20, 3, 0x00010030), DIERR_UNSUPPORTED, 'nothing by HID usage');
});

test('GetCapabilities takes either size of DIDEVCAPS', ()=>{
    const f = mouse();
    for (const size of [24, 44])
    {
        f.memory.setU32(AT.caps, size);
        assert.equal(f.bridge.call(f.device, 'GetCapabilities', [AT.caps]), DI_OK, `${size}`);
        assert.equal(f.memory.u32(AT.caps + 0x0c), 3, 'three axes');
    }
    f.memory.setU32(AT.caps, 68);
    assert.equal(f.bridge.call(f.device, 'GetCapabilities', [AT.caps]), DIERR_INVALIDPARAM);
});

test('a format built against DirectX 3\'s headers names any instance 0xff, under any version', ()=>{
    // DIDFT_ANYINSTANCE was 0x0000FF00 before DirectInput 5; a mouse format
    // built against those headers asks for its X axis as type 0xff03, and
    // read as a word that is instance 255, which no mouse has.
    for (const version of [0x0300, 0x0700])
    {
        const f = fixture();
        assert.equal(f.dinput.libraries['DINPUT.dll']
            .DirectInputCreateA.handler([INSTANCE, version, AT.out, 0]), DI_OK);
        const root = f.memory.u32(AT.out);
        writeGuid(f.memory, AT.guid, GUID_SysMouse);
        assert.equal(f.bridge.call(root, 'CreateDevice', [AT.guid, AT.out, 0]), DI_OK);
        const device = f.memory.u32(AT.out);
        const AXIS_3 = 0x0000ff03;
        const BUTTON_3 = 0x0000ff0c;
        const format = dataFormat(f.memory, 16, [
            { guid: GUID_XAxis, offset: 0, type: AXIS_3 },
            { guid: GUID_YAxis, offset: 4, type: AXIS_3 },
            { guid: GUID_ZAxis, offset: 8, type: (DIDFT_OPTIONAL | AXIS_3) >>> 0 },
            ...[0, 1, 2, 3].map(button=>({
                guid: null, offset: 12 + button, type: (DIDFT_OPTIONAL | BUTTON_3) >>> 0,
            })),
        ]);
        assert.equal(f.bridge.call(device, 'SetDataFormat', [format]), DI_OK, `version ${version}`);
        assert.equal(f.bridge.call(device, 'Acquire', []), DI_OK);
        f.dinput.post({ kind: 'mouseMove', x: 5, y: 7 });
        f.dinput.post({ kind: 'mouseButton', code: 0, down: true });
        assert.equal(f.bridge.call(device, 'GetDeviceState', [16, AT.state]), DI_OK);
        const view = new DataView(f.memory.bytes.buffer);
        assert.deepEqual([view.getInt32(AT.state, true), view.getInt32(AT.state + 4, true),
            f.memory.bytes[AT.state + 12]], [5, 7, 0x80], 'the axes and the first button');
    }
});

test('CoCreateInstance reaches DirectInput 8 through its class object, which waits for'
    + ' Initialize', ()=>{
    // HKCR\CLSID\{25E609E4-...}\InprocServer32 names dinput8.dll; COM asks its
    // DllGetClassObject for the factory and the factory for the object.
    const f = fixture();
    const CLSID_DirectInput8 = '{25E609E4-B259-11CF-BFC7-444553540000}';
    const IID_IClassFactory = '{00000001-0000-0000-C000-000000000046}';
    const library = f.dinput.libraries['DINPUT8.dll'];
    writeGuid(f.memory, AT.guid, CLSID_DirectInput8);
    writeGuid(f.memory, AT.iid, IID_IClassFactory);
    assert.equal(library.DllGetClassObject.handler([AT.guid, AT.iid, AT.out]), DI_OK);
    const factory = f.memory.u32(AT.out);
    assert.equal(f.bridge.recordAt(factory).id, IID_IClassFactory);

    writeGuid(f.memory, AT.iid, IID_IDirectInput8A);
    assert.equal(f.bridge.call(factory, 'CreateInstance', [0, AT.iid, AT.out]), DI_OK);
    const root = f.memory.u32(AT.out);
    assert.equal(f.bridge.recordAt(root).id, IID_IDirectInput8A);
    // Until Initialize, what it would do is refused (Wine's dinput.c
    // test_CoCreateInstance); what is malformed is refused first.
    const DIERR_NOTINITIALIZED = 0x80070015 | 0;
    writeGuid(f.memory, AT.guid, GUID_SysMouse);
    f.memory.setU32(AT.state, 0xdeadbeef);
    assert.equal(f.bridge.call(root, 'CreateDevice', [AT.guid, AT.state, 0]),
        DIERR_NOTINITIALIZED);
    assert.equal(f.memory.u32(AT.state), 0, 'the pointer zeroed');
    assert.equal(f.bridge.call(root, 'CreateDevice', [AT.guid, 0, 0]), 0x80004003 | 0);
    assert.equal(f.bridge.call(root, 'EnumDevices', [0, 0x5000, 0, 0]), DIERR_NOTINITIALIZED);
    assert.equal(f.bridge.call(root, 'EnumDevices', [0, 0x5000, 0, ~0 >>> 0]),
        DIERR_INVALIDPARAM);
    assert.equal(f.bridge.call(root, 'GetDeviceStatus', [AT.guid]), DIERR_NOTINITIALIZED);
    assert.equal(f.bridge.call(root, 'GetDeviceStatus', [0]), 0x80004003 | 0);
    assert.equal(f.bridge.call(root, 'RunControlPanel', [0, 0]), DIERR_NOTINITIALIZED);
    assert.equal(f.bridge.call(root, 'RunControlPanel', [0, ~0 >>> 0]), DIERR_INVALIDPARAM);
    assert.equal(f.bridge.call(root, 'Initialize', [INSTANCE, 0x0800]), DI_OK);
    assert.equal(f.bridge.call(root, 'GetDeviceStatus', [AT.guid]), DI_OK, 'and then answered');

    assert.equal(f.bridge.call(factory, 'CreateInstance', [0x1234, AT.iid, AT.out]),
        0x80040110 | 0, 'no aggregation');
    writeGuid(f.memory, AT.guid, '{25E609E0-B259-11CF-BFC7-444553540000}');
    writeGuid(f.memory, AT.iid, IID_IClassFactory);
    assert.equal(library.DllGetClassObject.handler([AT.guid, AT.iid, AT.out]),
        0x80040111 | 0, 'DirectInput 7 is dinput.dll\'s class, not this library\'s');
    assert.equal(f.memory.u32(AT.out), 0);
});

test('a device with no data format is not acquired, so its format can still be set', ()=>{
    // A program that acquires its keyboard before it sets the format: Windows
    // refuses the Acquire (Wine's test_acquire), and the format set after it
    // and the reads after that work. Taken anyway, the format was refused as
    // DIERR_ACQUIRED and every GetDeviceState answered E_INVALIDARG.
    const f = fixture();
    const device = createDevice(f, GUID_SysKeyboard);
    assert.equal(f.bridge.call(device, 'Acquire', []), DIERR_INVALIDPARAM);
    assert.equal(f.bridge.call(device, 'SetDataFormat', [dataFormat(f.memory, 256)]), DI_OK);
    assert.equal(f.bridge.call(device, 'Acquire', []), DI_OK);
});

test('DirectInput 8 registers a held mouse or keyboard for raw input, an earlier does not', ()=>{
    // Wine's device8.c test_mouse_keyboard: INPUTSINK to DIEmWin while held
    // non-exclusively, NOLEGACY with CAPTUREMOUSE or NOHOTKEYS exclusively,
    // and nothing once let go of.
    /** @type {string[]} */
    const said = [];
    const f = fixture({ windows: { 0x100: 'top' }, foreground: ()=>0x100,
        rawInput: { claim: (usage, flags)=>{
            said.push(`claim ${usage} ${flags.toString(16)}`);
            return 0x77;
        }, release: usage=>void said.push(`release ${usage}`) } });
    const keys = device8(f, GUID_SysKeyboard, false);
    assert.equal(f.bridge.call(keys, 'SetDataFormat', [dataFormat(f.memory, 256)]), DI_OK);
    assert.equal(f.bridge.call(keys, 'Acquire', []), DI_OK);
    assert.equal(f.bridge.call(keys, 'Unacquire', []), DI_OK);
    const rat = device8(f, GUID_SysMouse, false);
    assert.equal(f.bridge.call(rat, 'SetDataFormat', [dataFormat(f.memory, 16)]), DI_OK);
    assert.equal(f.bridge.call(rat, 'SetCooperativeLevel', [0x100, 0x1 | 0x4]), DI_OK);
    assert.equal(f.bridge.call(rat, 'Acquire', []), DI_OK);
    assert.equal(f.bridge.call(rat, 'Unacquire', []), DI_OK);
    assert.deepEqual(said, ['claim 6 100', 'release 6', 'claim 2 230', 'release 2']);

    const old = keyboard(f);
    assert.equal(f.bridge.call(old.device, 'Unacquire', []), DI_OK);
    assert.equal(said.length, 4, 'DirectInput 7 reads without raw input');
});

test('a 64-bit process: the format\'s pointers are quadwords, a buffered entry is 24 bytes,'
    + ' an interface comes out whole', ()=>{
    // DIDATAFORMAT: 32 bytes, rgodf at 24. DIOBJECTDATAFORMAT: pguid 0, dwOfs 8,
    // dwType 12, dwFlags 16: 24 bytes. DIDEVICEOBJECTDATA: uAppData a UINT_PTR at 16.
    const f = fixture({ pointerSize: 8 });
    f.memory.bytes.fill(0xcc, AT.out, AT.out + 16);
    writeGuid(f.memory, AT.guid, GUID_SysMouse);
    assert.equal(f.bridge.call(f.root, 'CreateDevice', [AT.guid, AT.out, 0]), DI_OK);
    const device = f.memory.u32(AT.out);
    assert.deepEqual([f.memory.u32(AT.out + 4), f.memory.u32(AT.out + 8)], [0, 0xcccccccc],
        'the device\'s pointer, whole');

    assert.equal(f.bridge.call(device, 'SetDataFormat', [dataFormat(f.memory, 16)]),
        DIERR_INVALIDPARAM, 'the 32-bit layout is not a 64-bit process\'s');
    const entries = [
        { guid: GUID_YAxis, offset: 0, type: ANY_AXIS },
        { guid: GUID_XAxis, offset: 4, type: ANY_AXIS },
        { guid: null, offset: 8, type: ANY_BUTTON },
    ];
    writeGuid(f.memory, 0xd0000, GUID_YAxis);
    writeGuid(f.memory, 0xd0010, GUID_XAxis);
    entries.forEach((one, index)=>{
        const at = 0xc0000 + index * 24;
        f.memory.setU32(at, one.guid === GUID_YAxis ? 0xd0000 : one.guid ? 0xd0010 : 0);
        f.memory.setU32(at + 4, 0);
        f.memory.setU32(at + 8, one.offset);
        f.memory.setU32(at + 12, one.type);
        f.memory.setU32(at + 16, 0);
    });
    [32, 24, 2, 12, entries.length, 0, 0xc0000, 0].forEach((word, index)=>
        f.memory.setU32(AT.format + index * 4, word));
    assert.equal(f.bridge.call(device, 'SetDataFormat', [AT.format]), DI_OK);
    setBufferSize(f, device, 8);
    f.dinput.post({ kind: 'mouseMove', x: 3, y: -2 });
    f.dinput.post({ kind: 'mouseButton', code: 0, down: true });
    assert.equal(f.bridge.call(device, 'GetDeviceState', [12, AT.state]), DI_OK);
    const view = new DataView(f.memory.bytes.buffer);
    assert.deepEqual([view.getInt32(AT.state, true), view.getInt32(AT.state + 4, true),
        f.memory.bytes[AT.state + 8]], [-2, 3, 0x80]);

    f.memory.setU32(AT.count, 10);
    assert.equal(f.bridge.call(device, 'GetDeviceData',
        [DIDEVICEOBJECTDATA.SIZE_DX8, AT.data, AT.count, 0]), DIERR_INVALIDPARAM,
    'twenty bytes is a 32-bit process\'s entry');
    assert.equal(f.bridge.call(device, 'GetDeviceData', [24, AT.data, AT.count, 0]), DI_OK);
    assert.equal(f.memory.u32(AT.count), 3);
    assert.deepEqual([0, 1, 2].map(index=>f.memory.u32(AT.data + index * 24)), [4, 0, 8],
        'X, Y and the button at the format\'s offsets, 24 bytes apart');
});
