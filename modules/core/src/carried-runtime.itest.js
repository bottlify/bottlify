/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Whose Visual C++ 2013 runtime a process gets: the bottle's where it carries
 * MSVCR120.dll, the engine's where it does not, and never one of the pair from
 * each - a C++ library throws and allocates through the C runtime under it. The
 * answer is the same for what the program imports and for what a library it
 * loads later does.
 *
 * The files are stand-ins that answer what the engine's never would. The probe
 * is 1 when strlen was the file's, 2 when _Syserror_map was, both added.
 *
 * The older runtimes have no such rule: what they do is held here as it is.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

const STATUS_DLL_NOT_FOUND = 0xc0000135;
/** What the run-time program exits with when its library does not load. */
const NOT_LOADED = 9;
const STRLEN_ANSWER = 77;
const MAP_ANSWER = 88;
const SYSTEM32 = 'C:\\WINDOWS\\system32\\';
const BESIDE = 'C:\\App\\';

/** @param {number} value */
const u32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];
const text = (/** @type {string} */ value)=>[...new TextEncoder().encode(value), 0];

/** @typedef {32 | 64} Bits */
/** @typedef {{ iat: (name: string) => number, at: (name: string) => number,
 *     code: (offset: number) => number }} Places */

/** const char *std::_Syserror_map(int), as each width's compiler names it. @param {Bits} bits */
const mapName = bits=>(bits === 64 ? '?_Syserror_map@std@@YAPEBDH@Z'
    : '?_Syserror_map@std@@YAPBDH@Z');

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
        bytes, push,
        callTo: (/** @type {number} */ offset)=>relative([0xe8], code(offset)),
        callThrough: (/** @type {number} */ slot)=>(bits === 64 ? relative([0xff, 0x15], slot)
            : push(0xff, 0x15, ...u32(slot))),
        /** An address as the call's first argument, or its second. */
        address: (/** @type {number} */ to, second = false)=>(bits === 64
            ? relative([0x48, 0x8d, second ? 0x15 : 0x0d], to) : push(0x68, ...u32(to))),
        popped: ()=>(bits === 64 ? undefined : push(0x83, 0xc4, 0x04)),
    };
}

/** What a probe asks: strlen of a C runtime, and _Syserror_map of the C++ library over it. */
/** @typedef {{ c: string, cxx?: string }} Runtime */
/** @type {Runtime} */
const VC2013 = { c: 'MSVCR120.dll', cxx: 'MSVCP120.dll' };

/**
 * The probe, a routine that keeps EBX.
 *
 * @param {Bits} bits @param {Places} places @param {number} from @param {Runtime} runtime
 */
function probe(bits, places, from, { cxx }){
    const { iat, at } = places;
    const a = assembler(bits, places, from);
    a.push(0x53, ...bits === 64 ? [0x48, 0x83, 0xec, 0x20] : []);
    a.address(at('two'));
    a.callThrough(iat('strlen'));
    a.popped();
    a.push(0x31, 0xdb, 0x83, 0xf8, STRLEN_ANSWER, 0x0f, 0x94, 0xc3); // ebx = eax == 77
    if (cxx)
    {
        a.push(...bits === 64 ? [0x31, 0xc9] : [0x6a, 0x00]);
        a.callThrough(iat(mapName(bits)));
        a.popped();
        a.push(0x83, 0xf8, MAP_ANSWER, 0x75, 0x03, 0x83, 0xcb, 0x02); // ebx |= 2 where eax == 88
    }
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
const probed = (bits, { c, cxx })=>({
    imports: { [c]: ['strlen'], ...cxx ? { [cxx]: [mapName(bits)] } : {} },
    data: { two: text('hi') },
});

/** A library whose one export answers a number. */
const standIn = (/** @type {Bits} */ bits, /** @type {string} */ name, /** @type {number} */ answer,
    /** @type {number} */ imageBase)=>buildExe({ bits, dll: true, imageBase, imports: {},
    exports: [{ name, offset: ROUTINE }], codeSize: 0x40,
    code: ()=>laid(DLL_MAIN(bits), [0xb8, ...u32(answer), 0xc3]) });

const FILES = {
    'msvcr120.dll': (/** @type {Bits} */ bits)=>standIn(bits, 'strlen', STRLEN_ANSWER, 0x21000000),
    'msvcp120.dll': (/** @type {Bits} */ bits)=>standIn(bits, mapName(bits), MAP_ANSWER, 0x22000000),
};

/** A program that imports the runtime itself. @param {Bits} bits @param {Runtime} [runtime] */
function importing(bits, runtime = VC2013){
    const { imports, data } = probed(bits, runtime);
    return { executable: buildExe({ bits, data, codeSize: 0x80,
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

/** A program that loads a library which imports it. @param {Bits} bits @param {Runtime} [runtime] */
function loading(bits, runtime = VC2013){
    const library = buildExe({ bits, dll: true, imageBase: 0x23000000, ...probed(bits, runtime),
        exports: [{ name: 'probe', offset: ROUTINE }], codeSize: 0x80,
        code: places=>laid(DLL_MAIN(bits), probe(bits, places, ROUTINE, runtime)) });
    const executable = buildExe({ bits, codeSize: 0x80,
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
    try
    {
        return { code: await app.run({ timeoutMs: 50000 }) >>> 0, own: app.systemLibraries() };
    }
    finally
    {
        await app.dispose();
    }
}

/** What each bottle carries, and what the probe or the refusal then is. */
const BOTTLES = /** @type {const} */ ([
    { carries: [], answer: 0, says: 'neither: the engine\'s pair' },
    { carries: ['msvcr120.dll', 'msvcp120.dll'], answer: 3, says: 'both: the bottle\'s pair' },
    { carries: ['msvcr120.dll'], answer: null, says: 'the C runtime alone: the other is missing' },
    { carries: ['msvcp120.dll'], answer: 0, says: 'the C++ library alone: the engine\'s pair' },
]);

for (const bits of /** @type {Bits[]} */ ([32, 64]))
{
    for (const { carries, answer, says } of BOTTLES)
    {
        for (const [where, folder] of carries.length === 0 ? [['nowhere', '']]
            : [['in system32', SYSTEM32], ['beside the program', BESIDE]])
        {
            const carried = carries.map(name=>({ path: folder + name, bytes: FILES[name](bits) }));
            test(`${bits}-bit, ${where}, ${says}`, { timeout: 60000 }, async()=>{
                assert.equal((await run(importing(bits), carried)).code,
                    answer ?? STATUS_DLL_NOT_FOUND, 'what the program imports');
                assert.equal((await run(loading(bits), carried)).code,
                    answer ?? NOT_LOADED, 'what a library it loads imports');
            });
        }
    }
}

test('a bottle keeps the pair its setup put in system32', { timeout: 60000 }, async()=>{
    const { own } = await run(importing(64), []);
    assert.deepEqual(own.filter((/** @type {string} */ name)=>
        /^msvc[rp]120\.dll$/i.test(name)), [],
    'neither is Windows\' own, to be left out of a bottle');
});

test('a 32-bit program on a 64-bit Windows finds SysWOW64\'s pair', { timeout: 60000 }, async()=>{
    const carried = [32, 64].flatMap(bits=>['msvcr120.dll', 'msvcp120.dll'].map(name=>({
        path: `C:\\WINDOWS\\${bits === 32 ? 'SysWOW64' : 'system32'}\\${name}`,
        bytes: FILES[/** @type {keyof typeof FILES} */ (name)](/** @type {Bits} */ (bits)) })));
    const machine = { machine: 'amd64', windows: 'win7' };
    assert.equal((await run(importing(32), carried, machine)).code, 3, 'its imports');
    assert.equal((await run(loading(32), carried, machine)).code, 3, 'a library it loads');
    assert.equal((await run(importing(32), carried.slice(2), machine)).code, 0,
        'the 64-bit pair alone is none of its');
});

/**
 * The older runtimes as they are today, 1 where the file answered: the program's imports, then a
 * library's it loads. 2005's is the engine's always (`runtimes`); of the others a file wins for
 * the program, one in system32 as PATH names that folder, and never for a library loaded later.
 */
for (const [c, answers] of /** @type {[string, number[]][]} */ ([
    ['MSVCR80.dll', [0, 0]], ['MSVCR90.dll', [1, 0]], ['MSVCR71.dll', [1, 0]]]))
{
    test(`${c} in the bottle: the file for the program ${answers[0]}, for a library ${answers[1]}`,
        { timeout: 60000 }, async()=>{
            for (const folder of [BESIDE, SYSTEM32])
            {
                const carried = [{ path: folder + c,
                    bytes: standIn(32, 'strlen', STRLEN_ANSWER, 0x21000000) }];
                assert.deepEqual([(await run(importing(32, { c }), carried)).code,
                    (await run(loading(32, { c }), carried)).code], answers, folder);
            }
        });
}
