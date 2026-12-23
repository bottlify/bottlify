/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * OLE Automation's objects - error information, type libraries, records, a standard dispatch, a
 * picture - with every address past 4 GiB: no method cuts one or takes it for null.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { processAt, wrongAddresses } from '../../graphics/seam/wide.fixture.js';
import { guestOf, methodsOf, oleEnv, programOf, slotOf } from '../ole32/wide-ole.fixture.js';
import { createErrorInfoObjects } from './errorinfo.js';
import { createAutomationFunctions } from './functions.js';
import { createAdapter, createTypeLibraryObjects } from './objects.js';
import { PICTYPE, createPictureObjects } from './picture.js';
import { createRecordInfoObjects } from './recordinfo.js';
import { createStdDispatchObjects } from './stddispatch.js';
import { createInvoker } from './invoke.js';
import { TKIND_RECORD, VT_BSTR, VT_I2, VT_R8, parseTypeLib, recordLayout } from './typelib.js';

/** @typedef {import('../../graphics/seam/wide.fixture.js').WideProcess} WideProcess */
/** @typedef {(word: number) => number} Part  an argument's memory */

const P = null;
const DISPATCH_PROPERTYGET = 2;
const DISPATCH_PROPERTYPUT = 4;
const PAST_4_GIB = 2 ** 32 + 0x20000000;
const ABOVE_2_GIB = 0x90000000;
const IID = {
    ERROR_INFO: '{1CF2B120-547D-101B-8E65-08002B2BD119}',
    DISPATCH: '{00020400-0000-0000-C000-000000000046}',
    PICTURE: '{7BF80980-BF32-101A-8BBB-00AA00300CAB}',
    PICTURE_DISP: '{7BF80981-BF32-101A-8BBB-00AA00300CAB}',
    PERSIST_STREAM: '{00000109-0000-0000-C000-000000000046}',
};
const library = parseTypeLib(
    new Uint8Array(readFileSync(new URL('./msft-typelib.bin', import.meta.url))));
/** ISetupBasicFeature, an interface whose methods have names and parameters. */
const INTERFACE = 10;
const plain = (/** @type {number} */ vt)=>({ vt, element: null, hreftype: -1, array: null });
/** A record with a pointer in it, written for 32 bits: an I4, a BSTR, an I2 and a VARIANT. */
const RECORD = /** @type {any} */ ({ sysKind: 1, imports: [], typeInfos: [{ name: 'row',
    kind: TKIND_RECORD, guid: '{4029F190-CA4A-4611-AEB9-673983CB96DD}', instanceSize: 32,
    alignment: 8, variables: [['id', 3, 0], ['text', 8, 4], ['flag', 2, 8],
        ['value', 12, 16]].map(([name, vt, offset])=>({ name, offset,
        type: plain(/** @type {number} */ (vt)) })) }] });

/** What the objects are made over in `process`. @param {WideProcess} process */
const hostOf = process=>{
    const { ole } = oleEnv(process);
    const { guest, call } = programOf(process);
    const allocateBstr = (/** @type {string} */ text)=>{
        const at = process.allocateFar(text.length * 2 + 8) + 4;
        guest.writeWide(at, text);
        return at;
    };
    const saw = (/** @type {number} */ at)=>{
        process.seen.add(at);
        return 0;
    };
    return { guest, call, heap: ole.heap, publish: ole.vtables.publish, adapt: createAdapter,
        allocateBstr, readBstr: ()=>'', freeBstr: saw, clearVariant: saw,
        copyVariant: (/** @type {number} */ to, /** @type {number} */ from)=>saw(to) + saw(from),
        copyBstr: (/** @type {number} */ at)=>at, thread: ()=>null, callerThread: ()=>null,
        allocate: ole.heap.allocate, free: ole.heap.free, gdi32: ()=>1, user32: ()=>1,
        divergence: ()=>{} };
};
/** @param {WideProcess} process @param {number} pointer @param {string} iid */
const as = (process, pointer, iid)=>
    oleEnv(process).ole.publish(process.vtables.objectAt(pointer), iid);
const errorInfo = (/** @type {WideProcess} */ process)=>
    createErrorInfoObjects(hostOf(process)).create();
const typeLib = (/** @type {WideProcess} */ process)=>
    createTypeLibraryObjects(/** @type {any} */ (hostOf(process))).open(library, 'C:\\lib.tlb');
const typeInfo = (/** @type {number} */ index)=>async(/** @type {WideProcess} */ process)=>{
    const on = typeLib(process);
    const out = process.allocateFar(8);
    assert.equal(await process.call(on, slotOf(process, on, 'GetTypeInfo'), [index, out]), 0);
    return guestOf(process).ptr(out);
};
const record = (/** @type {WideProcess} */ process)=>createRecordInfoObjects(
    /** @type {any} */ (hostOf(process))).create(RECORD, RECORD.typeInfos[0], process.base);
const dispatch = async(/** @type {WideProcess} */ process)=>as(process,
    await createStdDispatchObjects(/** @type {any} */ (hostOf(process)))
        .create(0, process.base, process.base), IID.DISPATCH);
/** A picture of no kind yet, or of a bitmap. */
const picture = (/** @type {string} */ iid, type = PICTYPE.BITMAP)=>
    (/** @type {WideProcess} */ process)=>{
        const guest = guestOf(process);
        const [description, out] = [process.allocateFar(24), process.allocateFar(8)];
        guest.set32s(description, [24, type]);
        guest.setPtr(description + 8, 0x5000);
        assert.equal(createPictureObjects(/** @type {any} */ (hostOf(process)))
            .create(description, iid, false, out), 0);
        return guest.ptr(out);
    };
/** Names in the memory of an array of pointers. @param {number} word @param {string[]} names */
const namesAt = (word, ...names)=>(/** @type {WideProcess} */ process,
    /** @type {number} */ _, /** @type {Part} */ part)=>names.forEach((name, index)=>{
    const guest = guestOf(process);
    const at = process.allocateFar(64);
    guest.writeWide(at, name);
    guest.setPtr(part(word) + index * guest.pointerSize, at);
});
/** A name in an argument's memory. @param {number} word @param {string} text */
const nameAt = (word, text)=>(/** @type {WideProcess} */ process, /** @type {number} */ _,
    /** @type {Part} */ part)=>guestOf(process).writeWide(part(word), text);

const interfaceOf = (/** @type {string} */ called, /** @type {(process: any) => any} */ make,
    /** @type {import('../ole32/wide-ole.fixture.js').Calls} */ more = {})=>
    methodsOf(processAt(8, PAST_4_GIB), called, make, more);

const INTERFACES = [
    interfaceOf('ICreateErrorInfo', errorInfo),
    interfaceOf('IErrorInfo', process=>as(process, errorInfo(process), IID.ERROR_INFO)),
    interfaceOf('ITypeLib', typeLib, { before: { FindName: (process, _, part)=>{
        nameAt(0, 'ISetupBasicFeature')(process, _, part);
        guestOf(process).set16(part(4), 1);
    } } }),
    interfaceOf('ITypeInfo', typeInfo(INTERFACE), {
        // Name's getter, which takes nothing but what it answers through.
        given: { Invoke: [[P, 1, DISPATCH_PROPERTYGET, P, P, P, P]] },
        before: { GetIDsOfNames: namesAt(0, 'Name') },
    }),
    interfaceOf('IRecordInfo', record, { before: { GetField: nameAt(1, 'id'),
        GetFieldNames: (process, _, part)=>guestOf(process).set32(part(0), 4) } }),
    interfaceOf('IDispatch', dispatch),
    interfaceOf('IPicture', picture(IID.PICTURE)),
    interfaceOf('IPictureDisp', picture(IID.PICTURE_DISP),
        { given: { Invoke: [[0, P, 0, DISPATCH_PROPERTYGET, 0, P, 0, 0],
            [2, P, 0, DISPATCH_PROPERTYPUT, P, 0, 0, 0]] },
        before: { GetIDsOfNames: namesAt(1, 'handle') } }),
    interfaceOf('IPersistStream', picture(IID.PERSIST_STREAM)),
];
const of = (/** @type {string} */ one, /** @type {string[]} */ ...names)=>
    names.map(argument=>`${one}.${argument}`);
/** Arguments no method reads, and why. @type {Record<string, string>} */
const UNREAD = Object.fromEntries(/** @type {[string, string[]][]} */ ([
    ['answered E_NOTIMPL, which is said', [
        ...of('IRecordInfo', 'GetFieldNoCopy pvData', 'GetFieldNoCopy szFieldName',
            'GetFieldNoCopy pvarField', 'GetFieldNoCopy ppvDataCArray', 'PutField pvData',
            'PutField szFieldName', 'PutField pvarField', 'PutFieldNoCopy pvData',
            'PutFieldNoCopy szFieldName', 'PutFieldNoCopy pvarField'),
        ...of('ITypeInfo', 'CreateInstance pUnkOuter', 'CreateInstance riid',
            'GetDllEntry pBstrDllName', 'GetDllEntry pBstrName', 'GetDllEntry pwOrdinal')]],
    ['written only by a call that fails', of('ITypeInfo', 'Invoke pExcepInfo',
        'Invoke puArgErr')],
    ['a picture has no type information, and its members do not fail', of('IPictureDisp',
        'GetTypeInfo ppTInfo', 'GetIDsOfNames riid', 'Invoke riid', 'Invoke pExcepInfo',
        'Invoke puArgErr')],
    ['a metafile\'s own bounds, of which a bitmap has none', ['IPicture.Render pRcWBounds']],
]).flatMap(([why, which])=>which.map(argument=>[argument, why])));

test('no automation method cuts an address past 4 GiB, or takes one for null', async()=>{
    assert.deepEqual((await wrongAddresses(await Promise.all(INTERFACES), UNREAD, 8,
        PAST_4_GIB)).wrong, []);
});

test('a 32-bit program\'s automation pointers above 2 GiB are its own', async()=>{
    assert.deepEqual((await wrongAddresses(await Promise.all(INTERFACES), UNREAD, 4,
        ABOVE_2_GIB)).wrong, []);
});

/** Where oaidl.h's compilers put the fields, by the width of a pointer. */
const HEADERS = {
    4: { TYPEATTR: { SIZE: 76, instance: 36, kind: 40, funcs: 44, vft: 50, align: 52, flags: 54 },
        FUNCDESC: { SIZE: 52, parameters: 8, kind: 12, invoke: 16, count: 24, vft: 28, returns: 32,
            flags: 48 }, TYPEDESC: { vt: 4 }, ELEMDESC: { flags: 12 },
        VARDESC: { SIZE: 36, value: 8, type: 12, kind: 32 } },
    8: { TYPEATTR: { SIZE: 96, instance: 40, kind: 44, funcs: 48, vft: 54, align: 56, flags: 58 },
        FUNCDESC: { SIZE: 88, parameters: 16, kind: 24, invoke: 28, count: 36, vft: 40, returns: 48,
            flags: 80 }, TYPEDESC: { vt: 8 }, ELEMDESC: { flags: 24 },
        VARDESC: { SIZE: 64, value: 16, type: 24, kind: 60 } },
};

for (const [width, base] of /** @type {[4 | 8, number][]} */ ([[4, ABOVE_2_GIB],
    [8, PAST_4_GIB]]))
{
    const H = HEADERS[width];
    const bits = `${width * 8}-bit`;
    /**
     * @param {WideProcess} process @param {number} index @param {string} name
     * @param {number[]} args
     */
    const described = async(process, index, name, ...args)=>{
        const info = await typeInfo(index)(process);
        const out = process.allocateFar(8);
        assert.equal(await process.call(info, slotOf(process, info, name), [...args, out]), 0);
        return guestOf(process).ptr(out);
    };

    test(`an interface of a 32-bit library is described as the process lays it out, ${bits}`,
        async()=>{
            const process = processAt(width, base);
            const guest = guestOf(process);
            const type = await described(process, INTERFACE, 'GetTypeAttr');
            const A = H.TYPEATTR;
            assert.equal(guest.u32(type), 0xcc096170, 'its GUID');
            assert.deepEqual([A.instance, A.kind].map(at=>guest.u32(type + at)), [width, 3]);
            assert.deepEqual([A.funcs, A.vft, A.align, A.flags].map(at=>guest.u16(type + at)),
                [28, 35 * width, width, 0x1190]);

            const fn = await described(process, INTERFACE, 'GetFuncDesc', 10);
            const F = H.FUNCDESC;
            assert.deepEqual([guest.u32(fn), guest.u32(fn + F.kind), guest.u32(fn + F.invoke),
                guest.u16(fn + F.count), guest.u16(fn + F.vft),
                guest.u16(fn + F.returns + H.TYPEDESC.vt)], [7, 1, 2, 1, 17 * width, 25]);
            // [out, retval] ISetupFeatureLog **: a pointer to a pointer to a type of the library.
            const parameter = guest.ptr(fn + F.parameters);
            assert.equal(guest.u16(parameter + H.ELEMDESC.flags), 0xa);
            const [VT_PTR, VT_USERDEFINED] = [26, 29];
            const once = guest.ptr(parameter);
            const twice = guest.ptr(once);
            assert.deepEqual([parameter, once, twice].map(at=>guest.u16(at + H.TYPEDESC.vt)),
                [VT_PTR, VT_PTR, VT_USERDEFINED]);
            assert.equal(guest.u32(twice), 12 * 0x64);
            process.end();
        });

    test(`a constant's VARDESC points at its value, ${bits}`, async()=>{
        const process = processAt(width, base);
        const guest = guestOf(process);
        const ENUM = 11;
        const desc = await described(process, ENUM, 'GetVarDesc', 1);
        const [VAR_CONST, VT_I4] = [2, 3];
        assert.equal(guest.u32(desc + H.VARDESC.kind), VAR_CONST);
        const value = guest.ptr(desc + H.VARDESC.value);
        assert.equal(guest.u16(value), VT_I4);
        assert.equal(guest.u32(value + 8),
            library.typeInfos[ENUM].variables[1].constant?.value);
        process.end();
    });

    test(`a variant's string, array and interface are its own, copied and cleared, ${bits}`,
        async()=>{
            const process = processAt(width, base);
            const guest = guestOf(process);
            /** @type {[number, number][]} */
            const called = [];
            /** @type {Record<string, any>} */
            const functions = createAutomationFunctions(/** @type {any} */ ({
                ...hostOf(process), guest, registry: oleEnv(process).ole.registry,
                call: async(/** @type {number} */ entry, /** @type {number[]} */ [self])=>{
                    called.push([entry, self]);
                    return 0;
                } }));
            const run = (/** @type {string} */ name, /** @type {number[]} */ ...args)=>
                functions[name].handler(args);
            const [VT_BYREF, VT_ARRAY, VT_UI1, VT_UNKNOWN] = [0x4000, 0x2000, 17, 13];
            const [first, second, third] = [0, 0, 0].map(()=>process.allocateFar(24));
            const text = process.allocateFar(16);
            guest.writeWide(text, 'abc');

            guest.set16(first, VT_BSTR);
            guest.setPtr(first + 8, await run('SysAllocString', text));
            assert.equal(await run('VariantCopy', second, first), 0);
            const copy = guest.ptr(second + 8);
            assert.notEqual(copy, guest.ptr(first + 8));
            assert.equal(guest.text(copy, true, 8), 'abc');
            guest.set16(third, VT_BSTR | VT_BYREF);
            guest.setPtr(third + 8, first + 8);
            assert.equal(await run('VariantClear', second), 0);
            assert.equal(await run('VariantCopyInd', second, third), 0);
            assert.equal(guest.u16(second), VT_BSTR);
            assert.equal(guest.text(guest.ptr(second + 8), true, 8), 'abc',
                'a reference is followed');

            assert.equal(await run('VariantClear', second), 0);
            const array = await run('SafeArrayCreateVector', VT_UI1, 0, 4);
            guest.set16(first, VT_ARRAY | VT_UI1);
            guest.setPtr(first + 8, array);
            assert.equal(await run('VariantCopy', second, first), 0);
            assert.notEqual(guest.ptr(second + 8), array);
            assert.equal(await run('SafeArrayGetDim', guest.ptr(second + 8)), 1);

            const [object, table] = [process.allocateFar(16), process.allocateFar(32)];
            const [addRef, release] = [process.allocateFar(16), process.allocateFar(16)];
            guest.setPtr(object, table);
            guest.setPtr(table + width, addRef);
            guest.setPtr(table + 2 * width, release);
            guest.set16(first, VT_UNKNOWN);
            guest.setPtr(first + 8, object);
            assert.equal(await run('VariantCopy', second, first), 0);
            assert.equal(guest.ptr(second + 8), object);
            assert.equal(await run('VariantClear', second), 0);
            assert.deepEqual(called, [[addRef, object], [release, object]]);
            process.end();
        });

    test(`DispCallFunc lays a call out, and takes its answer, at the process's width, ${bits}`,
        async()=>{
            const process = processAt(width, base);
            const { guest } = hostOf(process);
            /** @type {{ entry: number, args: (number | bigint)[], copied?: number }[]} */
            const seen = [];
            const { DispCallFunc: callAt } = createAutomationFunctions(/** @type {any} */ ({
                ...hostOf(process), registry: oleEnv(process).ole.registry,
                call: (/** @type {number} */ entry, /** @type {(number | bigint)[]} */ args)=>{
                    seen.push({ entry, args, ...width === 8
                        ? { copied: guest.u32(Number(args[4]) + 8) } : {} });
                    return Object.assign(Promise.resolve(0x90001234 | 0), { high: 2 });
                } }));
            const [VT_I4, VT_VARIANT, CC_STDCALL] = [3, 12, 4];
            const [object, table, routine] = [0, 0, 0].map(()=>process.allocateFar(64));
            guest.setPtr(object, table);
            guest.setPtr(table + 3 * width, routine);
            const text = process.allocateFar(16);
            const given = [VT_I4, VT_R8, VT_BSTR, VT_VARIANT].map(()=>process.allocateFar(24));
            guest.set32(given[0] + 8, 42);
            guest.set64(given[1] + 8, 0x3ff8000000000001n);
            guest.setPtr(given[2] + 8, text);
            guest.set16(given[3], VT_I4);
            guest.set32(given[3] + 8, 9);
            const [types, values, result] = [16, 32, 24].map(process.allocateFar);
            [VT_I4, VT_R8, VT_BSTR, VT_VARIANT].forEach((vt, index)=>{
                guest.set16(types + index * 2, vt);
                guest.setPtr(values + index * width, given[index]);
            });
            assert.equal(await callAt.handler([object, 3 * width, CC_STDCALL, VT_BSTR, 4, types,
                values, result]), 0);
            const [{ entry, args, copied }] = seen;
            assert.equal(entry, routine);
            assert.equal(guest.u16(result), VT_BSTR);
            if (width === 4)
            {
                assert.deepEqual(args, [object, 42, 1, 0x3ff80000, text, VT_I4, 0, 9, 0]);
                assert.equal(guest.ptr(result + 8), 0x90001234);
            }
            else
            {
                assert.deepEqual(args.slice(0, 4).map(BigInt),
                    [object, 42, 0x3ff8000000000001n, text].map(BigInt));
                assert.notEqual(args[4], given[3], 'a VARIANT goes by the address of a copy');
                assert.equal(copied, 9);
                assert.equal(guest.ptr(result + 8), 0x2_9000_1234, 'RAX whole');
            }
            process.end();
        });

    test(`a method is called with its arguments at the width they are passed in, ${bits}`,
        async()=>{
            const process = processAt(width, base);
            const host = hostOf(process);
            const { guest } = host;
            /** @type {(number | bigint)[][]} */
            const calls = [];
            const invoker = createInvoker(/** @type {any} */ ({ ...host,
                call: async(/** @type {number} */ _, /** @type {(number | bigint)[]} */ args)=>{
                    calls.push(args);
                    return 0;
                } }));
            const VT_VARIANT = 12;
            const fn = /** @type {any} */ ({ name: 'Set', memberId: 1, vtableOffset: 12,
                invokeKind: 1, parameters: [VT_R8, VT_BSTR, VT_VARIANT, VT_I2].map(vt=>
                    ({ name: 'p', flags: 1, type: plain(vt) })) });
            // DISPPARAMS lists the arguments last first.
            const variant = width === 8 ? 24 : 16;
            const [values, params] = [process.allocateFar(4 * variant),
                process.allocateFar(2 * width + 8)];
            guest.setPtr(params, values);
            guest.set32(params + 2 * width, 4);
            const at = (/** @type {number} */ position)=>values + (3 - position) * variant;
            const text = process.allocateFar(16);
            guest.set16(at(0), VT_R8);
            guest.set64(at(0) + 8, 0x3ff8000000000000n);
            guest.set16(at(1), VT_BSTR);
            guest.setPtr(at(1) + 8, text);
            guest.set16(at(2), VT_I2);
            guest.set32(at(2) + 8, 9);
            guest.set16(at(3), VT_I2);
            guest.set32(at(3) + 8, 7);
            const type = /** @type {any} */ ({ name: 'IThing' });
            assert.equal(await invoker.invoke(RECORD, type, fn, base, 1, params, 0, 0, 0), 0);
            const [self, ...passed] = calls[0];
            assert.equal(self, base);
            if (width === 4)
            {
                assert.deepEqual(passed, [0, 0x3ff80000, text, VT_I2, 0, 9, 0, 7]);
            }
            else
            {
                const [number, string, byAddress, short] = passed;
                assert.deepEqual([number, string, short], [0x3ff8000000000000n, text, 7]);
                assert.ok(Number(byAddress) >= base, 'a VARIANT goes by the address of a copy');
                assert.notEqual(byAddress, at(2));
                assert.equal(guest.u32(Number(byAddress) + 8), 9);
            }
            process.end();
        });
}

for (const [width, base] of /** @type {[4 | 8, number][]} */ ([[4, ABOVE_2_GIB],
    [8, PAST_4_GIB]]))
{
    test(`OleLoadPictureFile reads the name in its VARIANT whole, ${width * 8}-bit`, async()=>{
        const process = processAt(width, base);
        const guest = guestOf(process);
        const { OleLoadPictureFile: load } = createAutomationFunctions(
            /** @type {any} */ ({ ...hostOf(process), registry: oleEnv(process).ole.registry }));
        const [name, out] = [process.allocateFar(64), process.allocateFar(8)];
        // Read whole, it is a URL, which is no path; 32-bit code leaves anything in the value's
        // high dword.
        guest.writeWide(name, 'http://example.com/a.bmp');
        guest.fill(out, 0xff, 8);
        assert.equal(await load.handler([VT_BSTR, 0, name | 0,
            width === 8 ? Math.floor(name / 2 ** 32) : -1, out]) | 0, 0x800a004b | 0);
        assert.equal(guest.ptr(out), 0);
        process.end();
    });
}

test('a record of a 32-bit library is laid out again for 64 bits, packed as it was', ()=>{
    const [type] = RECORD.typeInfos;
    assert.deepEqual(recordLayout(RECORD, type, 4), { offsets: [0, 4, 8, 16], size: 32, align: 8 });
    assert.deepEqual(recordLayout(RECORD, type, 8),
        { offsets: [0, 8, 16, 24], size: 48, align: 8 });
    // The same under pragma pack(2): the BSTR follows an I2 with no room between.
    const tight = { ...type, instanceSize: 6, alignment: 2, variables: [
        { type: plain(VT_I2), offset: 0 }, { type: plain(VT_BSTR), offset: 2 }] };
    assert.deepEqual(recordLayout(RECORD, tight, 8), { offsets: [0, 2], size: 10, align: 2 });
});
