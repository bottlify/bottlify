/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The graphics worker loads what plays the API a program draws through, and no other:
 * with the library - the program's import, or its LoadLibrary - and so before the
 * program can make a device and wait on the worker for its answers.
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

/** The part each API is played with (`remote/apis.js`), by its file. */
const PARTS = Object.freeze({ 'Direct3D 7 to 9': '/plays-d3d.js',
    'Direct3D 10 and 11': '/plays-d3d10.js', OpenGL: '/plays-opengl.js' });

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

/** The parts the worker had loaded by the program's end. @param {Uint8Array} executable */
async function playedAfter(executable){
    const directory = await mkdtemp(join(tmpdir(), 'graphics-code-'));
    try
    {
        const exe = join(directory, 'program.exe');
        await writeFile(exe, executable);
        const file = (/** @type {string} */ name)=>new URL(name, import.meta.url);
        const { stdout } = await promisify(execFile)(process.execPath, ['--import',
            file('./loaded-threads.fixture.js').href,
            fileURLToPath(file('./graphics-code.fixture.js')), exe],
        { env: { ...process.env, LOADED_AT: directory }, maxBuffer: 1 << 26 });
        const { code, loaded } = JSON.parse(stdout);
        assert.equal(code, 7);
        assert.ok(loaded.some((/** @type {string} */ url)=>url.endsWith('/remote/worker.js')),
            'the worker\'s own modules are seen');
        return Object.entries(PARTS).filter(([, own])=>
            loaded.some((/** @type {string} */ url)=>url.endsWith(own))).map(([part])=>part);
    }
    finally
    {
        await rm(directory, { recursive: true });
    }
}

for (const [what, how, parts] of /** @type {const} */ ([
    ['no drawing library', {}, []],
    ['Direct3D 9 imported', { imports: { 'd3d9.dll': ['Direct3DCreate9'] } }, ['Direct3D 7 to 9']],
    ['Direct3D 9 loaded by name', { load: 'd3d9.dll' }, ['Direct3D 7 to 9']],
    ['Direct3D 8 imported', { imports: { 'd3d8.dll': ['Direct3DCreate8'] } }, ['Direct3D 7 to 9']],
    ['DirectDraw imported', { imports: { 'DDRAW.dll': ['DirectDrawCreateEx'] } },
        ['Direct3D 7 to 9']],
    ['Direct3D 11 loaded by name', { load: 'd3d11.dll' }, ['Direct3D 10 and 11']],
    ['OpenGL imported', { imports: { 'OPENGL32.dll': ['glClear'] } }, ['OpenGL']],
    ['OpenGL loaded by name', { load: 'opengl32.dll' }, ['OpenGL']],
]))
{
    test(`a program with ${what}: the graphics worker plays ${
        parts.join() || 'nothing yet'}`,
    { timeout: 120000 }, async()=>{
        assert.deepEqual(await playedAfter(program(/** @type {any} */ (how))), parts);
    });
}
