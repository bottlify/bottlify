/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * check-pointer-outs.mjs's reading of one file: which writes of a pointer out
 * it counts, and which it leaves. The sweep over the layers is the check
 * itself (`npm run check:boundaries`).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dwordOuts } from './check-pointer-outs.mjs';

test('a pointer out written as a dword is counted, in a handler and in a method', ()=>{
    const code = [
        '/** HRESULT CoCreate(REFCLSID clsid, LPVOID *ppv) */',
        'CoCreate: { argBytes: 8, handler: ([clsid, out])=>{',
        '    guest.set32(out, 0);',
        '    guest.setPtr(out, made);',
        '} },',
        '/** HRESULT GetFont(UINT32 index, IDWriteFont**) */',
        '{ name: \'GetFont\', argBytes: 12, invoke: (o, [index, out])=>{',
        '    guest.set32s(out, [pointer]);',
        '    guest.set32(index, 0);',
        '} },',
    ].join('\n');
    assert.deepEqual(dwordOuts(code).map(one=>[one.name, one.line]),
        [['CoCreate', 3], ['GetFont', 8]]);
});

test('a signature in the spec itself is read, across its lines and past `args`', ()=>{
    const code = [
        '{ sig: \'HRESULT Lock(BYTE **data, \'',
        '    + \'DWORD *max)\',',
        '    name: \'Lock\', invoke: (object, [data, max])=>{',
        '        putU32s(data, [object.state.data]);',
        '        putU32s(max, [8]);',
        '    } },',
        'Create: { sig: \'HRESULT Create(REFIID iid, void **out)\', handler: args=>{',
        '    const [, out] = args;',
        '    guest.set32(wholeAddress(out), 0);',
        '} },',
    ].join('\n');
    assert.deepEqual(dwordOuts(code).map(one=>[one.name, one.line]), [['Lock', 4], ['Create', 9]]);
});

test('a count, a structure\'s address and a write past the spec are left', ()=>{
    const code = [
        '/** HRESULT GetCount(UINT32 *count, RECT* bounds, FILETIME *time) */',
        'GetCount: { argBytes: 12, handler: ([count, bounds, time])=>{',
        '    guest.set32(count, 1);',
        '    guest.set32s(bounds, [0, 0, 1, 1]);',
        '    guest.set32s(time, [0, 0]);',
        '} },',
        'Other: { argBytes: 4, handler: ([out])=>guest.set32(out, 0) },',
    ].join('\n');
    assert.deepEqual(dwordOuts(code), []);
});

test('a signature said as the spec\'s text is read, and a handle or a size through a pointer', ()=>{
    const code = [
        'NtMake: { sig: \'NTSTATUS NtMake(PHANDLE Made, ACCESS_MASK, \'',
        '    + \'PSIZE_T Size, PULONG Length)\',',
        '    handler: ([out, , size, length])=>{',
        '        const asked = guest.u32(size);',
        '        guest.set32(wholeAddress(out), made);',
        '        guest.set32(length, 4);',
        '        guest.set32(size + 4, 0);',
        '    } },',
        'TpAllocPool: signed(\'NTSTATUS TpAllocPool(TP_POOL **out, PVOID reserved)\',',
        '    fn(8, ([out])=>{',
        '        guest.set32(wholeAddress(out), pool);',
        '    })),',
        'TpRelease: signed(\'VOID TpRelease(TP_POOL *)\', act(4, ([out])=>guest.set32(out, 0))),',
    ].join('\n');
    assert.deepEqual(dwordOuts(`const table = {\n${code}\n};`).map(one=>[one.name, one.line]),
        [['NtMake', 5], ['NtMake', 6], ['TpAllocPool', 12]]);
});

test('a helper of the file that writes a dword is a write, one that writes a pointer is not', ()=>{
    const code = [
        'const answerOut = (address, value)=>{',
        '    if (address !== 0)',
        '    {',
        '        guest.set32(address, value);',
        '    }',
        '};',
        'const answerPtr = (address, value)=>guest.setPtr(address, value);',
        'const table = {',
        '    GetPath: { sig: \'HRESULT GetPath(PWSTR *path, DWORD *flags)\',',
        '        handler: ([out, flags])=>{',
        '        answerPtr(out, 0);',
        '        answerOut(out, text);',
        '        answerOut(flags, 1);',
        '    } },',
        '};',
    ].join('\n');
    assert.deepEqual(dwordOuts(code).map(one=>[one.name, one.line]), [['GetPath', 12]]);
});

test('a spec made by a function of the file is read there, under the signature it is given', ()=>{
    const code = [
        'const toText = wide=>({',
        '    argBytes: 8,',
        '    handler: ([sid, out])=>{',
        '        guest.set32(out, textOf(sid, wide));',
        '        return 1;',
        '    },',
        '});',
        'const closes = { handler: ([key, size])=>guest.set32(size, 4) };',
        'const table = {',
        '    ToTextA: signed(\'BOOL ToTextA(PSID Sid, LPSTR *Text)\', toText(false)),',
        '    CloseIt: signed(\'BOOL CloseIt(HKEY Key, PDWORD Size)\', closes),',
        '};',
    ].join('\n');
    assert.deepEqual(dwordOuts(code).map(one=>[one.name, one.line]), [['ToTextA', 4]]);
});

test('a helper is followed through whichever parameter it is given the pointer as', ()=>{
    const code = [
        'const make = (key, name, result, disposition = 0)=>{',
        '    guest.setPtr(name, 0);',
        '    guest.set32(result, open(key));',
        '    guest.set32(disposition, 1);',
        '};',
        'const makes = { handler: onKey((key, [, name, result, done])=>',
        '    make(key, read(name, [1, 2]), result, done)) };',
        'const table = {',
        '    MakeKey: signed(\'LONG MakeKey(HKEY, LPCSTR, PHKEY Result, PDWORD Done)\', makes),',
        '    MakeName: { sig: \'LONG MakeName(HKEY, HKEY *Name)\',',
        '        handler: ([key, name])=>make(key, name, 0) },',
        '};',
    ].join('\n');
    assert.deepEqual(dwordOuts(code).map(one=>[one.name, one.line]), [['MakeKey', 7]]);
});
