/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A process loads the code of the drawing API its program uses, and the graphics worker
 * what plays it, and neither any other: with the library - the program's import, or its
 * LoadLibrary - and so before the program can make a device and wait for its answers.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @param {number} value */
const u32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];
/** @param {string} text */
const cString = text=>[...text].map(c=>c.charCodeAt(0)).concat(0);

/** Each part by a file of its own: here (`api-code.js`), and where it is played (`remote/apis.js`). */
const PARTS = Object.freeze({
    'Direct3D to 9': { own: '/seam/d3d9.js', played: '/plays-d3d9-rust.js' },
    'Direct3D 10 and 11': { own: '/seam/d3d10.js', played: '/plays-d3d10.js' },
    OpenGL: { own: '/glu/exports.js', played: '/plays-opengl-rust.js' },
    Vulkan: { own: '/seam/vulkan.js', played: null },
});

/**
 * Exits 7, making no device; a library loaded by name must load.
 *
 * @param {{ imports?: Record<string, string[]>, load?: string }} how
 */
const program = ({ imports = {}, load })=>buildExe({
    imports: { 'KERNEL32.dll': ['LoadLibraryA', 'ExitProcess'], ...imports },
    data: { name: cString(load ?? '') },
    code: ({ iat, at })=>[
        ...load === undefined ? [] : [0x68, ...u32(at('name')), 0xff, 0x15,
            ...u32(iat('LoadLibraryA')), 0x85, 0xc0, 0x74, 0x08], //  test eax, eax; jz past
        0x6a, 7, 0xff, 0x15, ...u32(iat('ExitProcess')),
        0x6a, 8, 0xff, 0x15, ...u32(iat('ExitProcess')),
    ],
});

/**
 * Asks COM for DirectDraw 7, naming no library of it. Exits 7 where it is made.
 */
const byCom = ()=>buildExe({
    codeSize: 0x100,
    imports: { 'KERNEL32.dll': ['ExitProcess'], 'ole32.dll': ['CoInitialize', 'CoCreateInstance'] },
    data: {
        clsid: [...u32(0x3c305196), 0xdb, 0x50, 0xd3, 0x11, 0x9c, 0xfe,
            0, 0xc0, 0x4f, 0xd9, 0x30, 0xc5],
        iid: [...u32(0x15e65ec0), 0x9c, 0x3b, 0xd2, 0x11, 0xb9, 0x2f,
            0, 0x60, 0x97, 0x97, 0xea, 0x5b],
        out: [0, 0, 0, 0],
    },
    code: ({ iat, at })=>[
        0x6a, 0, 0xff, 0x15, ...u32(iat('CoInitialize')),
        0x68, ...u32(at('out')), 0x68, ...u32(at('iid')), 0x6a, 1, 0x6a, 0,
        0x68, ...u32(at('clsid')), 0xff, 0x15, ...u32(iat('CoCreateInstance')),
        0x83, 0xc0, 0x07, 0x50, 0xff, 0x15, ...u32(iat('ExitProcess')), //  add eax, 7
    ],
});

/** Chooses a pixel format and describes it with no OPENGL32 loaded. Exits 7 where both answer. */
const pixelFormat = ()=>buildExe({
    codeSize: 0x100,
    imports: { 'KERNEL32.dll': ['ExitProcess'], 'USER32.dll': ['GetDC'],
        'GDI32.dll': ['ChoosePixelFormat', 'DescribePixelFormat'] },
    // PIXELFORMATDESCRIPTOR: its size, version 1, a window's and OpenGL's, RGBA, 32 bits.
    data: { wanted: [40, 0, 1, 0, ...u32(0x24), 0, 32, ...new Array(30).fill(0)],
        described: new Array(40).fill(0) },
    code: ({ iat, at })=>[
        0x6a, 0, 0xff, 0x15, ...u32(iat('GetDC')), 0x89, 0xc6, //            mov esi, eax
        0x68, ...u32(at('wanted')), 0x56, 0xff, 0x15, ...u32(iat('ChoosePixelFormat')),
        0x68, ...u32(at('described')), 0x6a, 40, 0x50, 0x56,
        0xff, 0x15, ...u32(iat('DescribePixelFormat')),
        0x85, 0xc0, 0x74, 0x08, //                                           no formats: past
        0x0f, 0xb7, 0x05, ...u32(at('described')), //                 movzx eax, word [described]
        0x83, 0xe8, 33, //                                                   40 - 33 = 7
        0x50, 0xff, 0x15, ...u32(iat('ExitProcess')),
    ],
});

/**
 * A second thread asks for a pixel format there is none of, and so waits for OpenGL's code
 * while the first runs on. Exits 7 where each thread's last error is its own.
 */
const refusedOnAThread = ()=>buildExe({
    codeSize: 0x100,
    imports: { 'KERNEL32.dll': ['CreateThread', 'SetLastError', 'GetLastError', 'ExitProcess'],
        'USER32.dll': ['GetDC'], 'GDI32.dll': ['SetPixelFormat'] },
    data: { said: [0, 0, 0, 0] },
    code: ({ iat, at, code })=>{
        const second = 0x80;
        const call = (/** @type {string} */ name)=>[0xff, 0x15, ...u32(iat(name))];
        const main = [
            0x6a, 0, ...call('GetDC'),
            0x6a, 0, 0x6a, 0, 0x50, 0x68, ...u32(code(second)), 0x6a, 0, 0x6a, 0,
            ...call('CreateThread'),
            0x6a, 5, ...call('SetLastError'),
            0xa1, ...u32(at('said')), 0x85, 0xc0, 0x74, 0xf7, //              until it has said
            ...call('GetLastError'),
            0x03, 0x05, ...u32(at('said')), 0x2d, ...u32(1998), //            5 + 2000 - 1998
            0x50, ...call('ExitProcess'),
        ];
        return [...main, ...new Array(second - main.length).fill(0xcc),
            0x6a, 1, ...call('SetLastError'),
            0x6a, 0, 0x6a, 99, 0xff, 0x74, 0x24, 12, ...call('SetPixelFormat'),
            ...call('GetLastError'), 0xa3, ...u32(at('said')),
            0x31, 0xc0, 0xc2, 4, 0];
    },
});

/** Draws with Direct3D 9, runs C:\App\child.exe and exits as it did. */
const parentOf = ()=>buildExe({
    codeSize: 0x100,
    imports: { 'KERNEL32.dll': ['CreateProcessA', 'WaitForSingleObject', 'GetExitCodeProcess',
        'ExitProcess'], 'd3d9.dll': ['Direct3DCreate9'] },
    data: { child: cString('C:\\App\\child.exe'), startup: [68, ...new Array(67).fill(0)],
        started: new Array(16).fill(0), code: [0, 0, 0, 0] },
    code: ({ iat, at })=>[
        0x68, ...u32(at('started')), 0x68, ...u32(at('startup')),
        ...new Array(7).fill([0x6a, 0]).flat(), 0x68, ...u32(at('child')),
        0xff, 0x15, ...u32(iat('CreateProcessA')),
        0x6a, 0xff, 0xff, 0x35, ...u32(at('started')),
        0xff, 0x15, ...u32(iat('WaitForSingleObject')),
        0x68, ...u32(at('code')), 0xff, 0x35, ...u32(at('started')),
        0xff, 0x15, ...u32(iat('GetExitCodeProcess')),
        0xff, 0x35, ...u32(at('code')), 0xff, 0x15, ...u32(iat('ExitProcess')),
    ],
});

/**
 * The parts loaded by the program's end, in the process and in the graphics worker.
 *
 * @param {Uint8Array[]} executables  The program, and the child it runs.
 */
async function loadedAfter(executables){
    const directory = await mkdtemp(join(tmpdir(), 'graphics-code-'));
    try
    {
        const paths = await Promise.all(executables.map(async(bytes, index)=>{
            const path = join(directory, `program-${index}.exe`);
            await writeFile(path, bytes);
            return path;
        }));
        const file = (/** @type {string} */ name)=>new URL(name, import.meta.url);
        const { stdout } = await promisify(execFile)(process.execPath, ['--import',
            file('./loaded-threads.fixture.js').href,
            fileURLToPath(file('./graphics-code.fixture.js')), ...paths],
        { env: { ...process.env, LOADED_AT: directory }, maxBuffer: 1 << 26 });
        const { code, loaded, own } = JSON.parse(stdout);
        assert.equal(code, 7);
        assert.ok(loaded.some((/** @type {string} */ url)=>url.endsWith('/remote/worker.js')),
            'the worker\'s own modules are seen');
        assert.ok(own.some((/** @type {string} */ url)=>url.endsWith('/graphics/module.js')),
            'and the process\'s');
        const among = (/** @type {string[]} */ urls, /** @type {'own' | 'played'} */ where)=>
            Object.entries(PARTS).filter(([, part])=>part[where] !== null
                && urls.some(url=>url.endsWith(/** @type {string} */ (part[where]))))
                .map(([part])=>part);
        return { process: among(own, 'own'), worker: among(loaded, 'played') };
    }
    finally
    {
        await rm(directory, { recursive: true });
    }
}

for (const [what, how, parts] of /** @type {const} */ ([
    ['no drawing library', {}, []],
    ['Direct3D 9 imported', { imports: { 'd3d9.dll': ['Direct3DCreate9'] } }, ['Direct3D to 9']],
    ['Direct3D 9 loaded by name', { load: 'd3d9.dll' }, ['Direct3D to 9']],
    ['Direct3D 8 imported', { imports: { 'd3d8.dll': ['Direct3DCreate8'] } }, ['Direct3D to 9']],
    ['DirectDraw imported', { imports: { 'DDRAW.dll': ['DirectDrawCreateEx'] } },
        ['Direct3D to 9']],
    ['Direct3D 11 loaded by name', { load: 'd3d11.dll' }, ['Direct3D 10 and 11']],
    ['OpenGL imported', { imports: { 'OPENGL32.dll': ['glClear'] } }, ['OpenGL']],
    ['OpenGL loaded by name', { load: 'opengl32.dll' }, ['OpenGL']],
    ['GLU loaded by name', { load: 'glu32.dll' }, ['OpenGL']],
]))
{
    test(`a program with ${what}: ${parts.join() || 'no drawing API'}, and no other`,
        { timeout: 120000 }, async()=>{
            assert.deepEqual(await loadedAfter([program(/** @type {any} */ (how))]),
                { process: parts, worker: parts });
        });
}

test('Vulkan loaded by name: drawn in the process, so the worker has nothing to play',
    { timeout: 120000 }, async()=>{
        assert.deepEqual(await loadedAfter([program({ load: 'vulkan-1.dll' })]),
            { process: ['Vulkan'], worker: [] });
    });

for (const [what, executables, parts] of /** @type {const} */ ([
    ['DirectDraw asked of COM', [byCom()], ['Direct3D to 9']],
    ['a pixel format chosen before OPENGL32 is loaded', [pixelFormat()], ['OpenGL']],
    ['a pixel format refused on a second thread', [refusedOnAThread()], ['OpenGL']],
    ['a child drawing with another API than its parent',
        [parentOf(), program({ imports: { 'OPENGL32.dll': ['glClear'] } })],
        ['Direct3D to 9', 'OpenGL']],
]))
{
    test(`${what}: ${parts.join(' and ')}, and no other`, { timeout: 120000 }, async()=>{
        assert.deepEqual(await loadedAfter([...executables]),
            { process: parts, worker: parts });
    });
}
