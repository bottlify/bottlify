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

test('a helper that writes through any parameter is one, and so is one that hands it on', ()=>{
    const code = [
        'const openToken = (process, out)=>{',
        '    guest.set32(out, host.handles.open(\'token\', { process }));',
        '};',
        'const opened = (process, out)=>openToken(process >>> 0, out);',
        '/** BOOL OpenToken(HANDLE process, PHANDLE out) */',
        'OpenToken: { argBytes: 8, handler: ([process, out])=>opened(process, out) },',
        '/** BOOL OpenLevel(DWORD level, SAFER_LEVEL_HANDLE *out) */',
        'OpenLevel: { argBytes: 8, handler: ([level, out])=>openToken(out, level) },',
    ].join('\n');
    assert.deepEqual(dwordOuts(code).map(one=>[one.name, one.line]), [['OpenToken', 6]]);
});
