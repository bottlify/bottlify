/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Whose Visual C++ runtime a process gets: the bottle's where it carries the C runtime's file,
 * the engine's where it does not, and never two C runtimes of one year. The answer is the same
 * for what the program imports and for what a library it loads later does. And a library the
 * engine answers whose copy lies in the system folder: never that one, whichever road leads there.
 *
 * The files are stand-ins that answer what the engine's never would. The probe is 1 when the C
 * runtime's strlen was the file's, 2 when the C++ library's member was, both added.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

const STATUS_DLL_NOT_FOUND = 0xc0000135;
/** What the run-time program exits with when its library does not load. */
const NOT_LOADED = 9;
const STRLEN_ANSWER = 77;
const MEMBER_ANSWER = 88;
const SYSTEM32 = 'C:\\WINDOWS\\system32\\';
const BESIDE = 'C:\\App\\';

/** @param {number} value */
const u32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];
const text = (/** @type {string} */ value)=>[...new TextEncoder().encode(value), 0];

/** @typedef {32 | 64} Bits */
/** @typedef {{ iat: (name: string) => number, at: (name: string) => number,
 *     code: (offset: number) => number }} Places */

const STRING = '?$basic_string@DU?$char_traits@D@std@@V?$allocator@D@2@@std@@';
/** size_type std::string::size() const, of the runtimes whose library has the string. */
const SIZE = { 32: `?size@${STRING}QBEIXZ`, 64: `?size@${STRING}QEBA_KXZ` };

/**
 * A pair, the member asked of its C++ library, and what the probe answers where the bottle has
 * neither file, both, the C runtime alone and the C++ library alone; null is a library missing.
 *
 * @typedef {{ c: string, cxx: string, member: Record<Bits, string>,
 *     answers: (number | null)[] }} Runtime
 */
/** @type {Runtime[]} */
const RUNTIMES = [
    { c: 'MSVCR71.dll', cxx: 'MSVCP71.dll', member: SIZE, answers: [0, 3, null, 2] },
    // 2005's C runtime is the engine's whoever's copy there is.
    { c: 'MSVCR80.dll', cxx: 'MSVCP80.dll', member: SIZE, answers: [0, 2, 0, 2] },
    { c: 'MSVCR90.dll', cxx: 'MSVCP90.dll', member: SIZE, answers: [0, 3, null, 2] },
    // 2013's C++ library asks its C runtime for more than the engine's has.
    { c: 'MSVCR120.dll', cxx: 'MSVCP120.dll', answers: [0, 3, null, 0], member: {
        32: '?_Syserror_map@std@@YAPBDH@Z', 64: '?_Syserror_map@std@@YAPEBDH@Z' } },
];

/**
 * Bytes from an offset of the code on, operands absolute at 32 bits and relative at 64.
 *
 * @param {Bits} bits @param {Places} places @param {number} from
 */
function assembler(bits, { code }, from){
    /** @type {number[]} */
    const bytes = [];
    const push = (/** @type {number[]} */ ...more)=>void bytes.push(...more);
    const relative = (/** @type {number[]} */ op, /** @type {number} */ to)=>
        push(...op, ...u32(to - (code(from + bytes.length) + op.length + 4)));
    return {
        bytes, push, relative,
        callTo: (/** @type {number} */ offset)=>relative([0xe8], code(offset)),
        callThrough: (/** @type {number} */ slot)=>(bits === 64 ? relative([0xff, 0x15], slot)
            : push(0xff, 0x15, ...u32(slot))),
        /** An address as the call's first argument, or its second. */
        address: (/** @type {number} */ to, second = false)=>(bits === 64
            ? relative([0x48, 0x8d, second ? 0x15 : 0x0d], to) : push(0x68, ...u32(to))),
        popped: ()=>(bits === 64 ? undefined : push(0x83, 0xc4, 0x04)),
    };
}

/**
 * The probe, a routine that keeps EBX.
 *
 * @param {Bits} bits @param {Places} places @param {number} from @param {Runtime} runtime
 */
function probe(bits, places, from, { member }){
    const { iat, at } = places;
    const a = assembler(bits, places, from);
    a.push(0x53, ...bits === 64 ? [0x48, 0x83, 0xec, 0x20] : []);
    a.address(at('two'));
    a.callThrough(iat('strlen'));
    a.popped();
    a.push(0x31, 0xdb, 0x83, 0xf8, STRLEN_ANSWER, 0x0f, 0x94, 0xc3); // ebx = eax == 77
    a.address(at('object')); // the argument of a function, and `this` of a member
    a.push(...bits === 64 ? [] : [0x8b, 0x0c, 0x24]); // mov ecx, [esp]
    a.callThrough(iat(member[bits]));
    a.popped();
    a.push(0x83, 0xf8, MEMBER_ANSWER, 0x75, 0x03, 0x83, 0xcb, 0x02); // eax == 88: ebx |= 2
    a.push(0x89, 0xd8, ...bits === 64 ? [0x48, 0x83, 0xc4, 0x20] : [], 0x5b, 0xc3);
    return a.bytes;
}

/** DllMain, which answers TRUE. @param {Bits} bits */
const DLL_MAIN = bits=>[0xb8, 1, 0, 0, 0, ...bits === 64 ? [0xc3] : [0xc2, 0x0c, 0x00]];
const ROUTINE = 0x20;

/** @param {number[]} first @param {number[]} second  At `ROUTINE`. */
const laid = (first, second)=>[...first, ...new Array(ROUTINE - first.length).fill(0xcc),
    ...second];

/** @param {Bits} bits @param {Runtime} runtime */
const probed = (bits, { c, cxx, member })=>({
    imports: { [c]: ['strlen'], [cxx]: [member[bits]] },
    data: { two: text('hi'), object: new Array(64).fill(0) },
});

/** A library whose one export answers a number. */
const standIn = (/** @type {Bits} */ bits, /** @type {string} */ name, /** @type {number} */ answer,
    /** @type {number} */ imageBase, imports = {})=>buildExe({ bits, dll: true, imageBase, imports,
    exports: [{ name, offset: ROUTINE }], codeSize: 0x40,
    code: ()=>laid(DLL_MAIN(bits), [0xb8, ...u32(answer), 0xc3]) });

/**
 * The pair's files, in a folder.
 *
 * @param {Bits} bits @param {Runtime} runtime @param {string} folder
 */
const filesOf = (bits, { c, cxx, member }, folder)=>[
    { path: folder + c, bytes: standIn(bits, 'strlen', STRLEN_ANSWER, 0x21000000) },
    { path: folder + cxx, bytes: standIn(bits, member[bits], MEMBER_ANSWER, 0x22000000,
        { [c]: ['strlen'] }) },
];

/** A program that imports the runtime itself. @param {Bits} bits @param {Runtime} runtime
 *  @param {{ id: number, text: string }} [manifest] */
function importing(bits, runtime, manifest = undefined){
    const { imports, data } = probed(bits, runtime);
    return { executable: buildExe({ bits, data, codeSize: 0x80, ...manifest ? { manifest } : {},
        imports: { ...imports, 'KERNEL32.dll': ['ExitProcess'] },
        code: places=>{
            const a = assembler(bits, places, 0);
            a.push(...bits === 64 ? [0x48, 0x83, 0xec, 0x28] : []);
            a.callTo(ROUTINE);
            a.push(...bits === 64 ? [0x89, 0xc1] : [0x50]);
            a.callThrough(places.iat('ExitProcess'));
            return laid(a.bytes, probe(bits, places, ROUTINE, runtime));
        } }), files: [] };
}

/** A program that loads a library which imports it. @param {Bits} bits @param {Runtime} runtime
 *  @param {{ id: number, text: string }} [manifest] */
function loading(bits, runtime, manifest = undefined){
    const library = buildExe({ bits, dll: true, imageBase: 0x23000000, ...probed(bits, runtime),
        exports: [{ name: 'probe', offset: ROUTINE }], codeSize: 0x80,
        code: places=>laid(DLL_MAIN(bits), probe(bits, places, ROUTINE, runtime)) });
    const executable = buildExe({ bits, codeSize: 0x80, ...manifest ? { manifest } : {},
        imports: { 'KERNEL32.dll': ['LoadLibraryA', 'GetProcAddress', 'ExitProcess'] },
        data: { library: text('user.dll'), routine: text('probe') },
        code: places=>{
            const { iat, at } = places;
            const a = assembler(bits, places, 0);
            const wide = bits === 64;
            a.push(...wide ? [0x48, 0x83, 0xec, 0x28] : []);
            a.address(at('library'));
            a.callThrough(iat('LoadLibraryA'));
            a.push(...wide ? [0x48, 0x85, 0xc0] : [0x85, 0xc0]); // test eax, eax
            const jump = a.bytes.length;
            a.push(0x74, 0); // jz failed
            if (wide)
            {
                a.push(0x48, 0x89, 0xc1); // mov rcx, rax
                a.address(at('routine'), true);
            }
            else
            {
                a.address(at('routine'));
                a.push(0x50);
            }
            a.callThrough(iat('GetProcAddress'));
            a.push(0xff, 0xd0, ...wide ? [0x89, 0xc1] : [0x50]); // call eax; its answer
            a.callThrough(iat('ExitProcess'));
            a.bytes[jump + 1] = a.bytes.length - jump - 2;
            a.push(...wide ? [0xb9, ...u32(NOT_LOADED)] : [0x6a, NOT_LOADED]);
            a.callThrough(iat('ExitProcess'));
            return a.bytes;
        } });
    return { executable, files: [{ path: `${BESIDE}user.dll`, bytes: library }] };
}

/**
 * @param {{ executable: Uint8Array, files: { path: string, bytes: Uint8Array }[] }} program
 * @param {{ path: string, bytes: Uint8Array }[]} carried @param {any} [options]
 */
async function run({ executable, files }, carried, options = {}){
    const app = await createApp({ executable, imagePath: `${BESIDE}program.exe`,
        files: [...files, ...carried], ...options });
    /** @type {string[]} */
    const loaded = [];
    app.on('library-loaded', (/** @type {{ name: string }} */ { name })=>
        loaded.push(name.toLowerCase()));
    try
    {
        const code = await app.run({ timeoutMs: 50000 }) >>> 0;
        return { code, own: app.systemLibraries(), loaded };
    }
    finally
    {
        await app.dispose();
    }
}

/** What a bottle carries of a pair, in the order of `answers`. */
const BOTTLES = [[], [0, 1], [0], [1]];

for (const runtime of RUNTIMES)
{
    for (const bits of /** @type {Bits[]} */ ([32, 64]))
    {
        const says = `${runtime.c.slice(5, -4)}, ${bits} bits`;
        test(`${says}: whose runtime, by what the bottle carries`, { timeout: 60000 }, async()=>{
            for (const [index, carries] of BOTTLES.entries())
            {
                const answer = runtime.answers[index];
                for (const folder of carries.length === 0 ? [''] : [SYSTEM32, BESIDE])
                {
                    const carried = carries.map(one=>filesOf(bits, runtime, folder)[one]);
                    const what = `${carried.map(({ path })=>path).join(', ') || 'neither'}:`;
                    assert.equal((await run(importing(bits, runtime), carried)).code,
                        answer ?? STATUS_DLL_NOT_FOUND, `${what} the program's imports`);
                    assert.equal((await run(loading(bits, runtime), carried)).code,
                        answer ?? NOT_LOADED, `${what} a loaded library's imports`);
                }
            }
        });
    }
}

const ASSEMBLY = 'type="win32" name="Microsoft.VC90.CRT" version="9.0.21022.8" '
    + 'processorArchitecture="x86" publicKeyToken="1fc8b3b9a1e18e3b"';
const manifestOf = (/** @type {string} */ inside)=>
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><assembly '
    + `xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">${inside}</assembly>`;

test('2015\'s C++ library is the bottle\'s wherever it has the file', { timeout: 60000 }, async()=>{
    /** @type {Runtime} */
    const vc2015 = { c: 'VCRUNTIME140.dll', cxx: 'MSVCP140.dll', answers: [], member: {
        32: '?_Syserror_map@std@@YAPBDH@Z', 64: '?_Syserror_map@std@@YAPEBDH@Z' } };
    for (const bits of /** @type {Bits[]} */ ([32, 64]))
    {
        for (const [folder, carries] of /** @type {[string, number[]][]} */ (
            [['', []], [SYSTEM32, [1]], [BESIDE, [1]], [SYSTEM32, [0, 1]], [BESIDE, [0, 1]]]))
        {
            const carried = carries.map(one=>filesOf(bits, vc2015, folder)[one]);
            for (const program of [importing(bits, vc2015), loading(bits, vc2015)])
            {
                // The C runtime under it is asked by other rules, one for each name.
                assert.equal((await run(program, carried)).code & 2, carries.length ? 2 : 0,
                    `${bits} bits, ${carried.map(({ path })=>path).join(', ') || 'neither'}`);
            }
        }
    }
});

test('2008\'s files are found where the program\'s manifest names their assembly',
    { timeout: 60000 }, async()=>{
        const vc2008 = RUNTIMES[2];
        const manifest = { id: 1, text: manifestOf('<dependency><dependentAssembly>'
            + `<assemblyIdentity ${ASSEMBLY}/></dependentAssembly></dependency>`) };
        const folder = `${BESIDE}Microsoft.VC90.CRT\\`;
        const own = { path: `${folder}Microsoft.VC90.CRT.manifest`, bytes: new TextEncoder().encode(
            manifestOf(`<assemblyIdentity ${ASSEMBLY}/><file name="msvcr90.dll"/>`
                + '<file name="msvcp90.dll"/>')) };
        for (const [where, carried, answer] of /** @type {[string, any[], number][]} */ ([
            ['nowhere: the engine\'s', [], 0],
            ['installed', filesOf(32, vc2008, SYSTEM32), 3],
            ['in the assembly\'s folder', [own, ...filesOf(32, vc2008, folder)], 3]]))
        {
            assert.equal((await run(importing(32, vc2008, manifest), carried)).code, answer,
                `${where}, the program's imports`);
            const { code, loaded } = await run(loading(32, vc2008, manifest), carried);
            assert.equal(code, answer, `${where}, a loaded library's imports`);
            assert.deepEqual(loaded.filter(name=>name.startsWith('msvcr')),
                answer === 0 ? [] : ['msvcr90.dll'], `${where}, one for both libraries`);
        }
    });

test('a 32-bit program on a 64-bit Windows finds SysWOW64\'s files', { timeout: 60000 }, async()=>{
    const vc2013 = /** @type {Runtime} */ (RUNTIMES.find(({ c })=>c === 'MSVCR120.dll'));
    const theirs = filesOf(32, vc2013, 'C:\\WINDOWS\\SysWOW64\\');
    const other = filesOf(64, vc2013, SYSTEM32);
    const machine = { machine: 'amd64', windows: 'win7' };
    assert.equal((await run(importing(32, vc2013), [...theirs, ...other], machine)).code, 3);
    assert.equal((await run(loading(32, vc2013), [...theirs, ...other], machine)).code, 3);
    assert.equal((await run(importing(32, vc2013), other, machine)).code, 0,
        'the 64-bit files alone are none of its');
});

/**
 * A setup: copies the pair from its folder to system32, loads a library that imports it, then
 * runs a program that does. Exits with the library's answer and, times sixteen, the program's.
 *
 * @param {Bits} bits @param {Runtime} runtime @param {string} folder  The program's.
 */
function installing(bits, { c, cxx }, folder){
    const wide = bits === 64;
    const copies = [c, cxx].flatMap((name, index)=>[
        [`from${index}`, text(`C:\\Setup\\${name}`)], [`to${index}`, text(SYSTEM32 + name)]]);
    return buildExe({ bits, codeSize: 0x180,
        imports: { 'KERNEL32.dll': ['CopyFileA', 'LoadLibraryA', 'GetProcAddress',
            'CreateProcessA', 'WaitForSingleObject', 'GetExitCodeProcess', 'ExitProcess'] },
        data: { ...Object.fromEntries(copies), library: text('user.dll'), routine: text('probe'),
            child: text(`${folder}child.exe`),
            startup: [wide ? 104 : 68, ...new Array(103).fill(0)],
            process: new Array(24).fill(0), exit: new Array(4).fill(0) },
        code: places=>{
            const { iat, at } = places;
            const a = assembler(bits, places, 0);
            /**
             * A call whose arguments are numbers, addresses (`at`), what EAX holds (`answer`) or
             * the process's handle, the last pushed first; at 64 bits past four, on the stack.
             */
            const call = (/** @type {string} */ name,
                /** @type {(number | string)[]} */ ...args)=>
            {
                args.map((value, index)=>/** @type {const} */ ([value, index])).reverse()
                    .forEach(([value, index])=>(wide ? passed(value, index) : pushed(value)));
                a.callThrough(iat(name));
            };
            const pushed = (/** @type {number | string} */ value)=>{
                if (value === 'answer')
                {
                    a.push(0x50);
                }
                else if (value === 'handle')
                {
                    a.push(0xff, 0x35, ...u32(at('process')));
                }
                else if (typeof value === 'string')
                {
                    a.address(at(value));
                }
                else
                {
                    a.push(0x68, ...u32(value));
                }
            };
            /** Into RCX, RDX, R8, R9 or the stack, through RAX. */
            const passed = (/** @type {number | string} */ value, /** @type {number} */ index)=>{
                if (value === 'handle')
                {
                    a.relative([0x48, 0x8b, 0x05], at('process'));
                }
                else if (typeof value === 'number')
                {
                    a.push(0xb8, ...u32(value));
                }
                else if (value !== 'answer')
                {
                    a.relative([0x48, 0x8d, 0x05], at(value));
                }
                a.push(...[[0x48, 0x89, 0xc1], [0x48, 0x89, 0xc2], [0x49, 0x89, 0xc0],
                    [0x49, 0x89, 0xc1]][index] ?? [0x48, 0x89, 0x44, 0x24, index * 8]);
            };
            a.push(...wide ? [0x48, 0x83, 0xec, 0x58] : []); // ten arguments' room, aligned
            for (const index of [0, 1])
            {
                call('CopyFileA', `from${index}`, `to${index}`, 0);
            }
            call('LoadLibraryA', 'library');
            // The handle first: its register is the one the name goes through.
            a.push(...wide ? [0x48, 0x89, 0xc3] : [0x89, 0xc3]); // ebx = eax
            if (wide)
            {
                passed('routine', 1);
                a.push(0x48, 0x89, 0xd9); // mov rcx, rbx
            }
            else
            {
                pushed('routine');
                a.push(0x53);
            }
            a.callThrough(iat('GetProcAddress'));
            a.push(0xff, 0xd0, 0x89, 0xc3); // call eax; mov ebx, eax
            call('CreateProcessA', 'child', 0, 0, 0, 0, 0, 0, 0, 'startup', 'process');
            call('WaitForSingleObject', 'handle', 0xffffffff);
            call('GetExitCodeProcess', 'handle', 'exit');
            if (wide)
            {
                a.relative([0x8b, 0x05], at('exit'));
            }
            else
            {
                a.push(0xa1, ...u32(at('exit')));
            }
            a.push(0xc1, 0xe0, 0x04, 0x01, 0xd8); // eax * 16 + ebx
            call('ExitProcess', 'answer');
            return a.bytes;
        } });
}

for (const bits of /** @type {Bits[]} */ ([32, 64]))
{
    test(`each process of ${bits} bits asks for itself, as it starts`, { timeout: 60000 },
        async()=>{
            const vc2013 = RUNTIMES[3];
            const child = importing(bits, vc2013).executable;
            const { files } = loading(bits, vc2013);
            assert.equal((await run({ executable: installing(bits, vc2013, BESIDE), files: [
                ...files, ...filesOf(bits, vc2013, 'C:\\Setup\\'),
                { path: `${BESIDE}child.exe`, bytes: child }] }, [])).code, 3 * 16,
            'a setup keeps the engine\'s, what it runs has the files it installed');
            const folder = 'C:\\Child\\';
            assert.equal((await run({ executable: installing(bits, vc2013, folder), files: [
                ...files, ...filesOf(bits, vc2013, folder),
                { path: `${folder}child.exe`, bytes: child }] }, [])).code, 3 * 16,
            'files beside the child are the child\'s alone');
        });
}

/** D3DX9 of the February 2005 SDK, and the one question asked of it: is it that. */
const D3DX = { library: 'd3dx9_26.dll', name: 'D3DXCheckVersion', sdk: 32, version: 26 };
const D3DX_ANSWER = 66;

/** A program that asks it, by its import or by LoadLibrary. */
function asking(/** @type {Bits} */ bits, /** @type {boolean} */ atRunTime){
    const wide = bits === 64;
    return buildExe({ bits, codeSize: 0x80,
        imports: atRunTime ? { 'KERNEL32.dll': ['LoadLibraryA', 'GetProcAddress', 'ExitProcess'] }
            : { [D3DX.library]: [D3DX.name], 'KERNEL32.dll': ['ExitProcess'] },
        data: { library: text(D3DX.library), routine: text(D3DX.name) },
        code: places=>{
            const { iat, at } = places;
            const a = assembler(bits, places, 0);
            a.push(...wide ? [0x48, 0x83, 0xec, 0x28] : []);
            if (atRunTime)
            {
                a.address(at('library'));
                a.callThrough(iat('LoadLibraryA'));
                a.push(...wide ? [0x48, 0x89, 0xc3] : [0x89, 0xc3]); // ebx = eax
                a.address(at('routine'), true);
                a.push(...wide ? [0x48, 0x89, 0xd9] : [0x53]);
                a.callThrough(iat('GetProcAddress'));
            }
            a.push(...wide ? [0xba, ...u32(D3DX.version), 0xb9, ...u32(D3DX.sdk)]
                : [0x6a, D3DX.version, 0x6a, D3DX.sdk]);
            if (atRunTime)
            {
                a.push(0xff, 0xd0);
            }
            else
            {
                a.callThrough(iat(D3DX.name));
            }
            a.push(...wide ? [0x89, 0xc1] : [0x50]);
            a.callThrough(iat('ExitProcess'));
            return a.bytes;
        } });
}

for (const bits of /** @type {Bits[]} */ ([32, 64]))
{
    test(`the system folder's copy of a library the engine answers is not taken, ${bits} bits`,
        { timeout: 60000 }, async()=>{
            const copy = buildExe({ bits, dll: true, imageBase: 0x21000000, imports: {},
                exports: [{ name: D3DX.name, offset: ROUTINE }], codeSize: 0x40, code: ()=>laid(
                    DLL_MAIN(bits), [0xb8, ...u32(D3DX_ANSWER),
                        ...bits === 64 ? [0xc3] : [0xc2, 0x08, 0x00]]) });
            const installed = [{ path: SYSTEM32 + D3DX.library, bytes: copy }];
            for (const atRunTime of [false, true])
            {
                const program = { executable: asking(bits, atRunTime), files: [] };
                const how = atRunTime ? 'LoadLibrary' : 'an import';
                for (const path of ['', 'C:\\Tools;c:/windows/System32/'])
                {
                    assert.equal((await run(program, installed,
                        { environment: { PATH: path } })).code, 1, `${how}, PATH '${path}'`);
                }
                const environment = { PATH: 'C:\\Tools' };
                assert.equal((await run(program, [{ path: `${BESIDE}${D3DX.library}`,
                    bytes: copy }], { environment })).code, D3DX_ANSWER,
                `${how}: a copy beside the program is its own`);
                assert.equal((await run(program, [{ path: `C:\\Tools\\${D3DX.library}`,
                    bytes: copy }], { environment })).code, D3DX_ANSWER,
                `${how}: and one in a folder PATH names`);
            }
        });
}

test('a bottle keeps the runtimes its setup put in system32', { timeout: 60000 }, async()=>{
    const { own } = await run(importing(64, RUNTIMES[3]), []);
    assert.deepEqual(own.filter((/** @type {string} */ name)=>/^msvc[rp]\d+\.dll$/i.test(name)),
        ['MSVCR80.dll', 'MSVCP60.dll'], 'the only two that are never a file\'s');
});
