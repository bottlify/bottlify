/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Media Foundation's objects with every address past 4 GiB: no method cuts one or takes it for
 * null, and what the program put in comes back whole.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { processAt, wrongAddresses } from '../../graphics/seam/wide.fixture.js';
import {
    guestOf, madeBy, methodsOf, oleEnv, programOf, slotOf,
} from '../ole32/wide-ole.fixture.js';
import { createMfplatFunctions } from './functions.js';

/** @typedef {import('../../graphics/seam/wide.fixture.js').WideProcess} WideProcess */
/** @typedef {(process: any, pointer: number, part: (word: number) => number) => unknown} Before */
/** @typedef {(process: any, pointer: number, part: (word: number) => number) => Promise<void>} Later */

const P = null;
const PAST_4_GIB = 2 ** 32 + 0x20000000;
const ABOVE_2_GIB = 0x90000000;
const KEY = '{12345678-0000-0000-0000-000000000000}';
/** MF_MT_MAJOR_TYPE. */
const MAJOR_TYPE = '{48EBA18E-F8C9-4687-BF11-0A74C9F96A8F}';

/** @type {WeakMap<WideProcess, any>} */
const made = new WeakMap();
/** Media Foundation in `process`. @param {WideProcess} process */
const mfplat = process=>{
    const known = made.get(process);
    if (known)
    {
        return known;
    }
    const { ole } = oleEnv(process);
    const { guest, call } = programOf(process);
    const told = (/** @type {number} */ to, /** @type {number} */ from)=>{
        guest.fill(to, 0, 16);
        [to, from].forEach(at=>process.seen.add(at));
        return 0;
    };
    const { table } = createMfplatFunctions(/** @type {any} */ ({ guest, heap: ole.heap,
        vtables: ole.vtables, objectAt: process.vtables.objectAt, callerThread: ()=>0,
        callGuest: (/** @type {any} */ { entry, args })=>call(entry, args),
        propVariant: { copy: told, clear: ()=>0 },
        files: { open: async()=>({ handle: 1 }), size: async()=>8n, setSize: async()=>true,
            flush: async()=>true, modified: async()=>new Uint8Array(8), close: ()=>{},
            transfer: async(/** @type {any} */ ...[, , buffer, length])=>{
                process.seen.add(buffer);
                return { done: length };
            } } }));
    made.set(process, table);
    return table;
};
/** What an export of Media Foundation's makes. @param {string} name @param {any[]} args */
const of = (name, ...args)=>(/** @type {WideProcess} */ process)=>
    madeBy(process, mfplat(process)[name], ...args.map(one=>
        (typeof one === 'function' ? one(process) : one)));
const program = (/** @type {WideProcess} */ process)=>process.allocateFar(64);
const file = (/** @type {WideProcess} */ process)=>{
    const at = program(process);
    guestOf(process).writeWide(at, 'C:\\a.bin');
    return at;
};
/** @param {any} process @param {number} on @param {string} name @param {(number | bigint)[]} args */
const call = async(process, on, name, ...args)=>
    assert.equal(await process.call(on, slotOf(process, on, name), args) | 0, 0, name);

/** An item under the key the method is asked for, set by `setter` with the arguments given. */
const held = (/** @type {string} */ setter, /** @type {any[]} */ ...args)=>
    /** @type {Later} */ (async(process, on, part)=>{
        const key = part(0);
        guestOf(process).setGuid(key, KEY);
        await call(process, on, setter, key, ...args.map(one=>
            (typeof one === 'function' ? one(process) : one)));
    });
/** @type {Before} */
const text = (process, _, part)=>guestOf(process).writeWide(part(1), 'ab');
const number = held('SetUINT32', 7);
const string = held('SetString', file);
const bytes = held('SetBlob', program, 8);
/** A PROPVARIANT of a VT_UI4 in the second argument. @type {Before} */
const variant = (process, _, part)=>guestOf(process).set16(part(1), 19);
const attributes = {
    given: { GetString: [[P, P, 64, P]], GetBlob: [[P, P, 64, P]] },
    before: { GetItem: number, GetItemType: number, GetUINT32: number,
        GetUINT64: held('SetUINT64', 1, 0), GetDouble: held('SetDouble', 0, 0),
        GetGUID: held('SetGUID', program), GetStringLength: string, GetString: string,
        GetAllocatedString: string, GetBlobSize: bytes, GetBlob: bytes, GetAllocatedBlob: bytes,
        GetUnknown: held('SetUnknown', program), DeleteItem: number,
        SetItem: variant, CompareItem: variant, SetString: text,
        GetItemByIndex: /** @type {Later} */ (async(process, on)=>{
            const key = process.allocateFar(16);
            await call(process, on, 'SetUINT32', key, 7);
        }) },
};
/** @type {Later} */
const filled = async(process, on)=>
    call(process, on, 'AddBuffer', await of('MFCreateMemoryBuffer', 16)(process));

/** @type {Later} */
const major = async(process, on)=>{
    const [key, type] = [process.allocateFar(16), process.allocateFar(16)];
    guestOf(process).setGuid(key, MAJOR_TYPE);
    await call(process, on, 'SetGUID', key, type);
};
const store = async(/** @type {WideProcess} */ process)=>{
    const out = process.allocateFar(8);
    assert.equal(await mfplat(process).MFCreateAttributes.handler([out, 1]), 0);
    return guestOf(process).ptr(out);
};
const interfaceOf = (/** @type {string} */ called, /** @type {(process: any) => any} */ make,
    /** @type {import('../ole32/wide-ole.fixture.js').Calls} */ more = {})=>
    methodsOf(processAt(8, PAST_4_GIB), called, make, more);
const INTERFACES = [
    interfaceOf('IMFAttributes', store, attributes),
    interfaceOf('IMFMediaType', of('MFCreateMediaType'), { ...attributes, before: {
        ...attributes.before, GetMajorType: major, IsCompressedFormat: major } }),
    interfaceOf('IMFMediaBuffer', of('MFCreateMemoryBuffer', 16)),
    interfaceOf('IMFSample', of('MFCreateSample'), { ...attributes, before: {
        ...attributes.before, GetBufferByIndex: filled, ConvertToContiguousBuffer: filled,
        CopyToBuffer: filled, GetTotalLength: filled,
        GetSampleTime: (process, on)=>call(process, on, 'SetSampleTime', 1, 0),
        GetSampleDuration: (process, on)=>call(process, on, 'SetSampleDuration', 1, 0) } }),
    interfaceOf('IMFMediaEvent', of('MFCreateMediaEvent', 1, program, 0, program), attributes),
    interfaceOf('IMFAsyncResult', of('MFCreateAsyncResult', program, program, program)),
    interfaceOf('IMFByteStream', of('MFCreateFile', 3, 0, 0, file)),
];
/** Arguments no method reads, and why. @type {Record<string, string>} */
const UNREAD = Object.fromEntries([
    ...['BeginRead pb', 'BeginRead pCallback', 'BeginRead punkState', 'EndRead pResult',
        'EndRead pcbRead', 'BeginWrite pb', 'BeginWrite pCallback', 'BeginWrite punkState',
        'EndWrite pResult', 'EndWrite pcbWritten'].map(one=>
        [`IMFByteStream.${one}`, 'no work queue runs, which is said']),
    ['IMFMediaType.GetRepresentation out', 'a type with nothing in it has no representation'],
]);

test('no method of Media Foundation cuts an address past 4 GiB, or takes one for null', async()=>{
    assert.deepEqual((await wrongAddresses(await Promise.all(INTERFACES), UNREAD, 8,
        PAST_4_GIB)).wrong, []);
});

for (const [width, base] of /** @type {[4 | 8, number][]} */ ([[4, ABOVE_2_GIB],
    [8, PAST_4_GIB]]))
{
    test(`an interface, a result's state and aligned memory come back whole, ${width * 8}-bit`,
        async()=>{
            const process = processAt(width, base);
            const guest = guestOf(process);
            const [key, iid, out] = [process.allocateFar(16), process.allocateFar(16),
                process.allocateFar(8)];
            const [given, state] = [program(process), program(process)];
            const kept = await store(process);
            await call(process, kept, 'SetUnknown', key, given);
            await call(process, kept, 'GetUnknown', key, iid, out);
            assert.equal(guest.ptr(out), given);
            const result = await of('MFCreateAsyncResult', given, given, state)(process);
            assert.equal(await process.call(result,
                slotOf(process, result, 'GetStateNoAddRef'), []), state);
            const aligned = await of('MFCreateAlignedMemoryBuffer', 100, 511)(process);
            await call(process, aligned, 'Lock', out, 0, 0);
            const at = guest.ptr(out);
            assert.ok(at >= base && at % 512 === 0, at.toString(16));
            process.end();
        });
}

test('a 32-bit program\'s pointers above 2 GiB are its own', async()=>{
    assert.deepEqual((await wrongAddresses(await Promise.all(INTERFACES), UNREAD, 4,
        ABOVE_2_GIB)).wrong, []);
});
