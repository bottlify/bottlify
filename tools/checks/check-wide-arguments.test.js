/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    addressCuts, checkReturns, cutsIn, handFields, reachCuts, routineCuts, signedHandlers,
    wideCalls, wideMethods,
} from './check-wide-arguments.mjs';
import { sourceOf } from './handler-parameters.mjs';
import {
    layoutOf, namesOf, outsOf, pointersOf, resultOf, returnsPointer,
} from '../../modules/core/src/system/signature.js';

test('a signature is laid out as the 32-bit stack has it', ()=>{
    const layout = layoutOf('AUDCLNT_SHAREMODE mode, DWORD flags, REFERENCE_TIME duration,'
        + ' REFERENCE_TIME period, const WAVEFORMATEX *format, LPCGUID session');
    assert.deepEqual(layout.quad, [2, 4]);
    assert.deepEqual(layoutOf('double x, float y, GUID g, POINT p').floats, { 0: 'f64', 2: 'f32' });
    assert.deepEqual(layoutOf('CLSID clsid, POINT pt').structs, { 0: 4 });
    assert.deepEqual(layoutOf('void').quad, []);
});

/** What is found in a source's first handler. @param {string} text */
const judged = text=>{
    const source = sourceOf('planted.js', `const table = { ${text} };`);
    const [one] = signedHandlers(source);
    return { sig: one.sig, cuts: addressCuts(one).map(node=>node.getText(source)),
        fields: handFields(one, source) };
};

test('a handler cutting an address its own signature hands it whole is found', ()=>{
    const sig = "sig: 'BOOL Read(HANDLE file, LPVOID ' + 'out, DWORD size)'";
    assert.deepEqual(judged(`Read: { ${sig}, handler: ([file, out, size])=>
        use(file >>> 0, out >>> 0, size >>> 0) }`).cuts, ['out >>> 0'], 'the address alone');
    assert.deepEqual(judged(`Read: { ${sig}, handler: args=>use(args[1] | 0) }`).cuts,
        ['args[1] | 0']);
    assert.deepEqual(judged(`Read: signed('void Read(void *out)', {
        handler: ([out])=>use(out >>> 0) })`).cuts, ['out >>> 0'], 'a signature given beside');
    assert.deepEqual(judged(`Read: { sig: 'void Read(void *out)', convention: 'thiscall',
        handler: ([self, out])=>use(out >>> 0) }`).cuts, ['out >>> 0'], 'after its `this`');
    assert.deepEqual(judged(`x: { sig: 'HRESULT Read(void *out)', name: 'Read',
        invoke: (object, [out])=>use(out >>> 0) }`).cuts, ['out >>> 0'], 'a method');
    assert.deepEqual(judged(`Read: { ${sig}, handler: ([, out])=>((out >>> 0) === 0
        || !(out >>> 0) ? 0 : use(out)) }`).cuts, [], 'asked only whether it is null');
    assert.equal(judged('Read: { sig: made(name), handler: ([out])=>use(out >>> 0) }').sig, null,
        'a signature made as the module runs is not read');
});

test('a place named by hand is the signature\'s', ()=>{
    const head = "sig: 'HRESULT Seek(LARGE_INTEGER move, DWORD origin)', name: 'Seek'";
    assert.deepEqual(judged(`x: { ${head}, quadwords: [1], invoke: ()=>0 }`).fields, []);
    assert.deepEqual(judged(`x: { ${head}, quadwords: [2], invoke: ()=>0 }`).fields,
        ['quadwords [2] where the signature has [1]']);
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

test('a spec answering an address says so, and one answering none does not', ()=>{
    const problem = (/** @type {string} */ text)=>checkReturns(text).map(one=>one.problem);
    const alloc = '/** LPVOID VirtualAlloc(LPVOID at, SIZE_T size, DWORD type, DWORD protect) */\n';
    assert.match(String(problem(`${alloc}VirtualAlloc: { argBytes: 16, handler: ()=>0 },`)[0]),
        /without returns: 'pointer'/);
    assert.deepEqual(problem(
        `${alloc}VirtualAlloc: { returns: 'pointer', argBytes: 16, handler: ()=>0 },`), [null]);
    assert.match(String(problem('/** HANDLE CreateFileA(LPCSTR name) */\n'
        + 'CreateFileA: { returns: \'pointer\', argBytes: 4, handler: ()=>0 },')[0]), /no address/);
    assert.match(String(problem(`${alloc}VirtualAlloc: make(16),`)[0]), /without returns/,
        'a helper\'s spec is not taken on trust');
    assert.deepEqual(problem(`${alloc}VirtualAlloc: { ...make(16), returns: 'pointer' },`), [null]);
    assert.deepEqual(problem('/** PSTR StrChrA(PCSTR s, WORD c) */\n'
        + '...both(\'StrChr\', 8, ()=>0, { returns: \'pointer\' }),'), [null]);
    assert.match(String(problem('const allocator = { argBytes: 4, handler: ()=>0 };\n'
        + '/** void *malloc(size_t size) */\nmalloc: allocator,')[0]), /without returns/,
    'a spec named by a constant is that constant');
    assert.deepEqual(problem('/** void *Prose(int) is what it would be */\nconst x = 1;'), [],
        'a comment over no spec');
});

test('a size result is sign-extended, a pointer-sized integer either way (A278)', ()=>{
    const problem = (/** @type {string} */ text)=>checkReturns(text).map(one=>one.problem);
    const mbrtowc = '/** size_t mbrtowc(wchar_t *dest, const char *s, size_t n, mbstate_t *ps) */\n';
    assert.match(String(problem(
        `${mbrtowc}mbrtowc: { returns: 'pointer', argBytes: 16, handler: ()=>0xfffffffe },`)[0]),
    /no address/, '(size_t)-2 answered as a dword must come back as -2');
    assert.deepEqual(problem(`${mbrtowc}mbrtowc: { argBytes: 16, handler: ()=>0 },`), [null]);
    assert.equal(resultOf('SIZE_T'), 'value');
    assert.equal(resultOf('size_t *'), 'address');
    for (const type of ['ULONG_PTR', 'UINT_PTR', 'DWORD_PTR', 'uintptr_t', 'WPARAM'])
    {
        assert.equal(resultOf(type), 'either', type);
        const head = `/** ${type} GetClassLongPtrA(HWND hWnd, int nIndex) */\nGetClassLongPtrA: { `;
        assert.deepEqual(problem(`${head}returns: 'pointer', argBytes: 8, handler: ()=>0 },`),
            [null]);
        assert.deepEqual(problem(`${head}argBytes: 8, handler: ()=>0 },`), [null]);
    }
});

test('an address result by a P typedef, an address handle, a later line, an ordinal key', ()=>{
    const problem = (/** @type {string} */ text)=>checkReturns(text).map(one=>one.problem);
    assert.equal(resultOf('PSID_IDENTIFIER_AUTHORITY'), 'address');
    assert.equal(resultOf('PTP_POOL'), 'address');
    for (const type of ['POINT', 'LPARAM', 'PDH_STATUS'])
    {
        assert.equal(resultOf(type), 'value', type);
    }
    assert.match(String(problem('/** HANDLE GetProcessHeap(void) */\n'
        + 'GetProcessHeap: { argBytes: 0, handler: ()=>0 },')[0]), /without returns/,
    'a heap handle is its base');
    assert.match(String(problem('/**\n * Why it answers what it does.\n'
        + ' * PDWORD GetSidSubAuthority(PSID sid, DWORD n)\n */\n'
        + 'GetSidSubAuthority: { argBytes: 8, handler: ()=>0 },')[0]), /without returns/,
    'the signature on a later line of its comment');
    const ordinal = checkReturns('/** LPVOID Alloc(DWORD cb) - #71 */\n'
        + '\'#71\': { argBytes: 4, handler: ()=>0 },');
    assert.match(String(ordinal[0]?.problem), /without returns/, 'a spec under a quoted key');
    assert.equal(ordinal[0]?.key, '#71');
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
    // Over the A spec, with the W one after it and a second combined signature
    // on a later line over specs of its own: each function is read, and its
    // types' own A/W spellings (a LOCALE_ENUMPROCA/W, an LPCSTR/LPCWSTR) are
    // the types they are.
    const read = checkReturns(`/**
         * BOOL EnumSystemLocalesA/W(LOCALE_ENUMPROCA/W lpLocaleEnumProc, DWORD dwFlags)
         * BOOL EnumUILanguagesA/W(DWORD dwFlags, LPCSTR/LPCWSTR name, LONG_PTR lParam)
         */
        EnumSystemLocalesA: { argBytes: 8, handler: ()=>1 },
        EnumSystemLocalesW: { argBytes: 8, handler: ()=>1 },
        EnumUILanguagesA: { argBytes: 12, handler: ()=>1 },
        EnumUILanguagesW: { argBytes: 12, handler: ()=>1 },`, { exported: true });
    assert.deepEqual(read.map(one=>[one.name, pointersOf(one.params ?? '', { addresses: true })]), [
        ['EnumSystemLocalesA', [0]], ['EnumSystemLocalesW', [0]],
        ['EnumUILanguagesA', [1]], ['EnumUILanguagesW', [1]],
    ]);
    assert.deepEqual(layoutOf('HDC hdc, const DEVMODEA/W *init').quad, []);
});

test('a helper\'s signature on a later line is the specs it makes under that name', ()=>{
    const text = `/**
         * EnumCalendarInfo at either width:
         *
         *     BOOL EnumCalendarInfo(CALINFO_ENUMPROC, LCID, CALID Calendar, CALTYPE)
         */
        const calendarInfo = wide=>({ argBytes: 16, handler: ()=>1 });
        /** BOOL Beep(DWORD dwFreq, DWORD dwDuration) */
        Beep: { argBytes: 8, handler: ()=>1 },
        EnumCalendarInfoA: calendarInfo(false),
        EnumCalendarInfoW: calendarInfo(true),
        EnumCalendarInfoExA: other(false),`;
    const read = checkReturns(text, { exported: true });
    const places = read.map(one=>[one.name, pointersOf(one.params ?? '', { addresses: true })]);
    assert.deepEqual(places, [['Beep', []], ['EnumCalendarInfoA', [0]], ['EnumCalendarInfoW', [0]]],
        'only the specs that helper makes; and only for the table');
    assert.deepEqual(checkReturns(text).map(one=>one.name), ['Beep']);
});

test('the gate tries only addresses: a size is wide but no address', ()=>{
    assert.deepEqual(pointersOf('LPVOID at, SIZE_T size', { addresses: true }), [0]);
    assert.deepEqual(pointersOf('ULONG_PTR key, void *p', { addresses: true }), [1]);
});

test('a handler\'s own source cut back to a dword, in every form it takes its arguments', ()=>{
    // As `toString` gives it: a type comment first, a method, an async body.
    assert.deepEqual(cutsIn('/** @type {number[]} */ ([path, out])=>{\n'
        + '    if ((out >>> 0) === 0 || !(path >>> 0)) { return 0; }\n'
        + '    // out >>> 0 in a comment is no cut\n'
        + '    return write(out >>> 0, read(path | 0));\n}', [0, 1]), ['path | 0', 'out >>> 0']);
    assert.deepEqual(cutsIn('handler(args){ return read(args[1] >>> 0, args[0] >>> 0); }', [1]),
        ['args[1] >>> 0']);
    assert.deepEqual(cutsIn('async args=>body(args.map(a=>a >>> 0))', [2]),
        ['args.map(a=>a >>> 0)'], 'every argument cut at once');
    assert.deepEqual(cutsIn('([folder, ...rest])=>call(folder, rest.map(value=>value >>> 0))',
        [3]), ['rest.map(value=>value >>> 0)']);
    assert.deepEqual(cutsIn('([folder, ...rest])=>call(folder, rest.map(value=>value >>> 0))',
        [0]), [], 'the declared one is before the rest');
    // Named in the body, and only there.
    assert.deepEqual(cutsIn('args=>{ const [proc, data] = args; return run(proc >>> 0, data); }',
        [0]), ['proc >>> 0']);
    assert.deepEqual(cutsIn('args=>{ const [proc, size] = args; return run(proc, size >>> 0); }',
        [0]), []);
    // A null test, a truth test and a ternary keep the answer.
    assert.deepEqual(cutsIn('([p])=>(p >>> 0 === 0 ? 0 : (p >>> 0) ? read(wholeAddress(p)) : 1)',
        [0]), []);
});

test('a routine of the program\'s called at its low dword is found, however it is called', ()=>{
    const calls = (/** @type {string} */ text)=>routineCuts(text).map(({ call })=>call);
    assert.deepEqual(calls('await call(proc >>> 0, [data], thread)'), ['call(proc >>> 0']);
    assert.deepEqual(calls('host.call(\n    job.entry | 0,\n    [])'), ['call( job.entry | 0']);
    assert.deepEqual(calls('h.callGuest({ args, entry: to >>> 0 })'),
        ['callGuest({ args, entry: to >>> 0']);
    assert.deepEqual(calls('call(wholeAddress(proc), [point.x >>> 0])'), []);
    assert.deepEqual(routineCuts('one();\ncall(p >>> 0)').map(({ line })=>line), [2]);
});

test('a method given eight bytes by value is given them as the width passes them', ()=>{
    const methods = wideMethods();
    for (const name of ['seek', 'droptargetdragenter', 'droptargetdrop', 'streamsetsize', 'readat'])
    {
        assert.ok(methods.includes(name), name);
    }
    assert.ok(!methods.includes('read'), 'a count of four bytes');
    assert.ok(!methods.includes('run'), 'a filter\'s has a time, an object\'s none');
    const names = (/** @type {string} */ text)=>wideCalls(text, methods).wrong.map(one=>one.name);
    assert.deepEqual(names('await call(target, DROPTARGET_DRAG_ENTER, [data, keys, x, y]);'),
        ['DROPTARGET_DRAG_ENTER']);
    assert.deepEqual(names('callMethod(stream, SLOT.STREAM_SEEK, [0, 0, 1, out]);'),
        ['STREAM_SEEK']);
    assert.deepEqual(names('callMethod(stream, SLOT.STREAM_SEEK,\n    [...quad(0), 1, out]);'), []);
    assert.deepEqual(names('callMethod(stream, SLOT.STREAM_READ, [at, 4, out]);'), []);
    assert.equal(wideCalls('method(t, stream, 5, [0, 0, 0, 0]);', methods).unnamed, 1);
});

test('memory reached or answered by an address\'s low dword is found', ()=>{
    const cuts = (/** @type {string} */ text)=>reachCuts(text).map(({ cut })=>cut);
    assert.deepEqual(cuts('guest.set32(out >>> 0, 1);'), ['guest.set32(out >>> 0,']);
    assert.deepEqual(cuts('text.write((buffer >>> 0) + 2, size, path)'),
        ['text.write((buffer >>> 0)']);
    assert.deepEqual(cuts('return at < 0 ? 0 : (start >>> 0) + at * width.unit;'),
        ['(start >>> 0) + at * width.unit']);
    assert.deepEqual(cuts('kernel32.GetProcAddress\n    .handler([module, at]) >>> 0'),
        ['GetProcAddress .handler([module, at]) >>> 0']);
    assert.deepEqual(cuts('guest.set32(out, size >>> 0); kernel32.GetTickCount.handler([]) >>> 0;'
        + ' if ((start >>> 0) === 0) width.read(start);'), []);
});
