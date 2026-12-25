/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    argBytesOf, declarationOf, isDeclared, kindOf, layoutOf, namesOf, noRoomFor, noRoomOf, outsOf,
    parametersOf, partsOf, pointersOf, resultKindOf, returnsPointer, shapeOf, slotsOf,
} from './signature.js';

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

test('a signature is laid out as the 32-bit stack has it', ()=>{
    const layout = layoutOf('AUDCLNT_SHAREMODE mode, DWORD flags, REFERENCE_TIME duration,'
        + ' REFERENCE_TIME period, const WAVEFORMATEX *format, LPCGUID session');
    assert.deepEqual(layout.quad, [2, 4]);
    assert.deepEqual(layoutOf('double x, float y, GUID g, POINT p').floats, { 0: 'f64', 2: 'f32' });
    assert.deepEqual(layoutOf('CLSID clsid, POINT pt').structs, { 0: 4 });
    assert.deepEqual(layoutOf('void').quad, []);
});

test('a return type is an address by its star, its LP prefix or its name', ()=>{
    for (const type of ['LPVOID', 'void *', 'const char*', 'PVOID', 'HMODULE', 'SIZE_T', 'FARPROC',
        'IDirect3D9*', 'LPWSTR'])
    {
        assert.equal(returnsPointer(type), true, type);
    }
    for (const type of ['HANDLE', 'LRESULT', 'BOOL', 'DWORD', 'HRESULT', 'LONG_PTR', 'HWND', 'int'])
    {
        assert.equal(returnsPointer(type), false, type);
    }
});

test('the dwords that hold an address, as the 32-bit layout counts them', ()=>{
    assert.deepEqual(pointersOf('LPVOID at, SIZE_T size, DWORD type, DWORD protect'), [0, 1]);
    assert.deepEqual(pointersOf('HANDLE file, LONGLONG offset, PVOID out, const char *name'),
        [3, 4]);
    assert.deepEqual(pointersOf('GUID g, void *p'), [4]);
    assert.deepEqual(pointersOf('void'), []);
});

test('a pointer out is a pointer typedef with one star more, or any type with two', ()=>{
    assert.deepEqual(outsOf('REFIID riid, LPVOID *ppv'), [1]);
    assert.deepEqual(outsOf('UINT32 index, IDWriteFont**'), [1]);
    assert.deepEqual(outsOf('WCHAR const **text, LPOLESTR *name, LPSTREAM *stream'), [0, 1, 2]);
    assert.deepEqual(outsOf('DWORD *count, RECT*, FILETIME *time, SIZE_T *size, void const *key'),
        [], 'a count, a structure, a size and an address in are none');
});

test('a P... name that is an enum by value holds no address', ()=>{
    assert.deepEqual(pointersOf('PROCESS_DPI_AWARENESS value'), []);
    assert.deepEqual(pointersOf('HANDLE request, POWER_REQUEST_TYPE type'), []);
    assert.deepEqual(pointersOf('POWER_INFORMATION_LEVEL level, PVOID in, ULONG size, PVOID out,'
        + ' ULONG outSize'), [1, 3]);
    assert.deepEqual(pointersOf('HKEY root, const GUID *scheme, const GUID *sub,'
        + ' POWER_DATA_ACCESSOR access, ULONG index, UCHAR *buffer, DWORD *size'), [1, 2, 5, 6]);
});

test('a REF... typedef is a const pointer: REFIID, REFCLSID, REFGUID are addresses', ()=>{
    assert.deepEqual(pointersOf('REFCLSID rclsid, LPUNKNOWN outer, DWORD context, REFIID riid,'
        + ' LPVOID *out', { addresses: true }), [0, 1, 3, 4]);
    assert.deepEqual(pointersOf('REFGUID g, REFPROPVARIANT v, REFPROPERTYKEY k, REFFMTID f,'
        + ' REFKNOWNFOLDERID id'), [0, 1, 2, 3, 4]);
    // Not a REF typedef of a pointer: a 100 ns count and a double of seconds by value.
    assert.deepEqual(pointersOf('REFERENCE_TIME start, REFTIME seconds, void *p'), [4]);
});

test('a bare name is of the type before it, as C declares it; a lone type is unnamed', ()=>{
    // gluUnProject: three doubles before the pointers, not three dwords.
    assert.deepEqual(pointersOf('GLdouble winX, winY, winZ, const GLdouble *model,'
        + ' const GLdouble *proj, const GLint *viewport, GLdouble *objX, *objY, *objZ'),
    [6, 7, 8, 9, 10, 11]);
    assert.deepEqual(pointersOf('HWND, int, LPCSTR, UINT'), [2]);
    // A va_list is the address of the arguments.
    assert.deepEqual(pointersOf('char *buffer, const char *format, va_list'), [0, 1, 2]);
});

test('a signature that names several functions at once is each of them', ()=>{
    assert.deepEqual(namesOf('EnumSystemLocalesA/W'), ['EnumSystemLocalesA', 'EnumSystemLocalesW']);
    assert.deepEqual(namesOf('GetTextExtentExPointA/W/I'),
        ['GetTextExtentExPointA', 'GetTextExtentExPointW', 'GetTextExtentExPointI']);
    assert.deepEqual(namesOf('Get/SetConsoleCursorInfo'),
        ['GetConsoleCursorInfo', 'SetConsoleCursorInfo']);
    assert.deepEqual(namesOf('Read/WriteConsoleOutputA/W'), ['ReadConsoleOutputA',
        'ReadConsoleOutputW', 'WriteConsoleOutputA', 'WriteConsoleOutputW']);
    assert.deepEqual(namesOf('Module32First/Module32FirstW'), ['Module32First', 'Module32FirstW']);
    assert.deepEqual(namesOf('lstrlenA'), ['lstrlenA']);
    assert.deepEqual(layoutOf('HDC hdc, const DEVMODEA/W *init').quad, []);
});

test('a size is wide but no address', ()=>{
    assert.deepEqual(pointersOf('LPVOID at, SIZE_T size', { addresses: true }), [0]);
    assert.deepEqual(pointersOf('ULONG_PTR key, void *p', { addresses: true }), [1]);
});
