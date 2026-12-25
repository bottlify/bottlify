/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    KINDS,
    argBytesOf, declarationOf, isDeclared, kindOf, noRoomFor, noRoomOf, parametersOf, partsOf,
    pointersOf, resultKindOf, returnsPointer, shapeOf, slotsOf,
} from './signature.js';
import { allocationPerCall } from '../../../../tools/fixtures/allocation.mjs';

test('each parameter has the kind its typedef names, and its dwords of the 32-bit stack', ()=>{
    const params = parametersOf('HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam,'
        + ' REFERENCE_TIME t, double d, float f, GUID g, POINT pt, const RECT *rc,'
        + ' unsigned short n, WORD w, char c, BOOL b, HMODULE m, WNDPROC proc, MYSTERY x');
    assert.deepEqual(params.map(p=>p.kind), ['handle', 'u32', 'size', 'iptr', 'i64', 'f64',
        'f32', 'struct', 'struct', 'ptr', 'u16', 'u16', 'i8', 'i32', 'ptr', 'ptr', null]);
    assert.deepEqual(params.map(p=>p.words), [1, 1, 1, 1, 2, 2, 1, 4, 2, 1, 1, 1, 1, 1, 1, 1, 1]);
    assert.deepEqual(parametersOf('void'), []);
    assert.deepEqual(parametersOf('LPCSTR fmt, ...').map(p=>p.kind), ['ptr']);
});

test('an enumeration is a dword, a P or an H first in its name notwithstanding', ()=>{
    for (const type of ['PROCESSINFOCLASS', 'HEAP_INFORMATION_CLASS', 'POWER_REQUEST_TYPE',
        'PixelFormat', 'GpMatrixOrder', 'SE_OBJECT_TYPE'])
    {
        assert.equal(kindOf(`${type} one`), 'i32', type);
        assert.deepEqual(pointersOf(`HANDLE h, ${type} one`, { addresses: true }), [], type);
    }
    assert.equal(kindOf('HLINE line'), 'u32');
    assert.deepEqual(['COORD at', 'BLENDFUNCTION blend'].map(kindOf), ['struct', 'struct']);
});

test('the C library\'s and the host\'s opaque types have the kind the headers give them', ()=>{
    assert.deepEqual(['_locale_t locale', 'jmp_buf env', 'wint_t c', 'time_t t', '__time64_t t',
        'SOCKET s', 'SC_HANDLE h', 'MSIHANDLE h'].map(kindOf),
    ['ptr', 'ptr', 'u16', 'iptr', 'i64', 'handle', 'handle', 'u32']);
    assert.equal(resultKindOf('void operator'), 'void');
    assert.deepEqual(parametersOf('cef_thread_id_t id, void *task, int64 delay_ms')
        .map(p=>p.words), [1, 1, 2]);
});

test('a result has a kind too, void its own', ()=>{
    assert.equal(resultKindOf('void'), 'void');
    assert.equal(resultKindOf('LPVOID WINAPI'), 'ptr');
    assert.equal(resultKindOf('size_t'), 'size');
    assert.equal(resultKindOf('LRESULT CALLBACK'), 'iptr');
    assert.equal(resultKindOf('HANDLE'), 'handle');
    assert.equal(kindOf('enum D3DFORMAT fmt'), 'i32');
});

test('the address places count each wide parameter before them as the stack has it', ()=>{
    assert.deepEqual(pointersOf('REFERENCE_TIME a, LPVOID p, GUID g, void *q'), [2, 7]);
});

test('a routine of the program\'s is an address, however its type is named', ()=>{
    for (const type of ['WNDPROC', 'FONTENUMPROCA', 'LOCALE_ENUMPROCEX', 'DATEFMT_ENUMPROCEXEX',
        'WAITORTIMERCALLBACK', 'RTL_WAITORTIMERCALLBACKFUNC', 'ACMDRIVERENUMCB', '_onexit_t',
        'terminate_function', 'PAPCFUNC', 'EnumerateMetafileProc', 'DrawImageAbort'])
    {
        assert.deepEqual(pointersOf(`DWORD flags, ${type} routine`, { addresses: true }), [1],
            type);
    }
    assert.deepEqual(pointersOf('HWND window, BLENDFUNCTION blend', { addresses: true }), []);
    assert.equal(returnsPointer('_onexit_t'), true);
});

test('a signature comment is read in its parts, its line breaks and their stars out', ()=>{
    assert.deepEqual(partsOf('BOOL BitBlt(HDC hdc, int x,\n *             int y)'),
        { result: 'BOOL', name: 'BitBlt', params: 'HDC hdc, int x,              int y' });
    assert.equal(partsOf('const char * WINAPI Name(void)').result, 'const char * WINAPI');
    assert.throws(()=>partsOf('not a signature'), /not a signature/);
});

test('a signature declares the call of a function: bytes, wide arguments, addresses', ()=>{
    const call = declarationOf('LPVOID MapIt(HANDLE h, LARGE_INTEGER offset, SIZE_T size,'
        + ' LPCSTR name, double d, float f)');
    assert.equal(argBytesOf(call), 4 * (1 + 2 + 1 + 1 + 2 + 1));
    assert.deepEqual(call.quadwords, [1]);
    // A double is two dwords here and a slot there; the float is the sixth slot, past the
    // registers, where it is its stack slot's low dword and needs no word.
    assert.deepEqual(call.floats, { 5: 'f64' });
    assert.deepEqual(call.addresses, [4]);
    assert.deepEqual(call.sizes, [3]);
    assert.equal(call.returns, 'pointer');
    assert.equal(declarationOf('DWORD GetIt(void)').returns, undefined);
    assert.equal(declarationOf('int printf(const char *fmt, ...)').argBytes, 4);
});

test('a pointer-sized integer is taken by its sign, and a size is none of these', ()=>{
    const call = declarationOf('LRESULT Tell(HWND hwnd, WPARAM w, LPARAM l, SIZE_T bytes, '
        + 'DWORD_PTR *out, LONGLONG at, UINT_PTR id, INT_PTR n, LPVOID p)');
    assert.deepEqual(call.numbers, { 1: 'uptr', 2: 'iptr', 7: 'uptr', 8: 'iptr' });
    assert.deepEqual([call.sizes, call.addresses], [[3], [4, 9]]);
    assert.deepEqual(declarationOf('HRESULT Put(LONG_PTR n)', { method: true }).numbers,
        { 1: 'iptr' });
});

test('a method has its interface pointer first: on the stack it is a dword of argBytes', ()=>{
    const method = declarationOf('HRESULT Seek(LARGE_INTEGER move, DWORD origin,'
        + ' ULARGE_INTEGER *pos)', { method: true });
    assert.equal(argBytesOf(method), 4 * (1 + 2 + 1 + 1));
    assert.deepEqual(method.quadwords, [1]);
    assert.deepEqual(method.addresses, [0, 4], 'this and the pointer out');
    const thiscall = declarationOf('void Set(double d, int n)', { thiscall: true });
    assert.equal(argBytesOf(thiscall), 16, 'this is in ECX, and counted');
    assert.deepEqual(thiscall.floats, { 1: 'f64' });
});

test('an interface\'s slots are its methods\' names, dwords and signatures, in order', ()=>{
    const sigs = ['HRESULT Clear(DWORD count, const D3DRECT *rects, float z)', 'UINT Count(void)'];
    assert.deepEqual(slotsOf(sigs), [['Clear', 3, sigs[0]], ['Count', 0, sigs[1]]]);
    assert.throws(()=>slotsOf(['Clear']), /not a signature/);
});

test('a spec names a field beside its sig, and that is its own', ()=>{
    const spec = { sig: 'int Name(int a, int b)', argBytes: 12 };
    assert.equal(argBytesOf(spec), 12);
    assert.equal(argBytesOf({ sig: spec.sig }), 8);
    assert.equal(argBytesOf({ argBytes: 4 }), 4);
    assert.equal(argBytesOf({}), undefined);
    assert.deepEqual(shapeOf({ quadwords: [0] }), { quadwords: [0] });
});

test('a spec is declared by a signature, a decorated name or a field, not by its bytes', ()=>{
    assert.equal(isDeclared({ sig: 'BOOL Close(HANDLE h)' }), true);
    assert.equal(isDeclared({ argBytes: 4 }, { name: '??1exception@@UEAA@XZ' }), true);
    assert.equal(isDeclared(/** @type {any} */ ({ argBytes: 8, addresses: [1] })), true);
    assert.equal(isDeclared(/** @type {any} */ ({ argBytes: 8 }), { name: 'MsiLoadStringW' }),
        false);
});

test('what a function answers for want of memory is its result\'s type\'s to tell, or untold',
    ()=>{
        assert.equal(noRoomOf('HRESULT'), 0x8007000e);
        assert.equal(noRoomOf('NTSTATUS WINAPI'), 0xc0000017);
        assert.equal(noRoomOf('MMRESULT'), 7);
        for (const zero of ['BOOL', 'BOOLEAN', 'HWND', 'HDC', 'LPVOID', 'char *', 'ATOM'])
        {
            assert.equal(noRoomOf(zero), 0, zero);
        }
        assert.equal(noRoomOf('HANDLE', 'CreateEventExW'), 0);
        assert.equal(noRoomOf('HANDLE', 'FindFirstFileExA'), -1);
        assert.equal(noRoomFor({ sig: 'HANDLE CreateFileW(LPCWSTR name)' }), -1);
        assert.equal(noRoomFor({ sig: 'LONG RegOpenKeyA(HKEY key)', noRoom: 8 }), 8);
        assert.equal(noRoomFor({}), null);
        for (const untold of ['HFILE', 'DWORD', 'LONG', 'int', 'void', 'LRESULT'])
        {
            assert.equal(noRoomOf(untold), null, untold);
        }
    });

test('a type reads the same unnamed, named and among others, however often it was read', ()=>{
    /** What a signature says of its second parameter. @param {string} param */
    const said = param=>{
        const { argBytes, ...places } = declarationOf(`void F(int a, ${param})`);
        return { argBytes, ...places };
    };
    for (const type of KINDS.keys())
    {
        const alone = said(type);
        for (const again of [`${type} x`, `const ${type} x`, `${type} Named`, `${type} x`])
        {
            assert.deepEqual(said(again), alone, again);
        }
        assert.deepEqual(said(`${type} *x`).addresses, [1], `${type} *`);
        assert.deepEqual(said(`${type} x[4]`).addresses, [1], `${type} []`);
    }
    // The word after these may be the type and not a name.
    assert.deepEqual(said('unsigned char').dwords, { 1: 'u8' });
    assert.deepEqual(said('unsigned n').dwords, { 1: 'u32' });
    assert.notDeepEqual(said('struct in_addr').quadwords, said('struct sockaddr_x').structs);
});

test('a signature met first makes a few of what is kept of it', async()=>{
    let made = 0;
    const { heap } = await allocationPerCall(()=>{
        declarationOf(`BOOL Function${made++}(HWND hWnd, LPCWSTR lpText, DWORD dwFlags,
            void *out)`);
    });
    assert.ok(heap < 5000, `${heap} bytes`);
});
